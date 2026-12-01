"""Automatic live ingestion: the phone presses Start and the server does the rest.

Built on Task 14's LiveMultimediaRunner and RTSPFrameSource (capture subprocess, reconnects, bounded
queue) and Task 13's MultimediaPipeline (selection, OCR, vision, embedding, storage):

    MediaMTX live/<session_id> --(auto-detected)--> LiveMultimediaRunner
        each sampled frame (1/s) --> YuNet face blur --> FrameMemory (RAM, last 2 minutes)
        every LIVE_SAVE_EVERY_SECONDS --> MultimediaPipeline (skip blurry/duplicate, analyze, save 24 h)
    POST /api/v1/frames/keep --> the frames an answer used are analyzed and saved too

Without API keys (or with MULTIMEDIA_AI_ANALYSIS=off) the pipeline uses "no-AI" services that return
empty text and an uncertain empty caption: frames and images are still stored, nothing is invented.
"""

import json
import logging
import os
import re
import threading
import urllib.request
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

from dotenv import dotenv_values

from processing.object_detector import VisionResult
from processing.ocr_service import OCRResult
from processing.pipeline import FrameOutcome, MultimediaPipeline

log = logging.getLogger("multimedia.live")
ENV_FILE = Path(__file__).resolve().parents[1] / "api" / ".env"
LIVE_PATH = re.compile(r"^live/([0-9a-fA-F-]{36})$")


# ---------- settings ----------

# One setting from the environment or api/.env.
def setting(name: str, default: str) -> str:
    try:
        values = dotenv_values(ENV_FILE, interpolate=False)
    except Exception:
        values = {}
    value = os.environ.get(name, values.get(name, default))
    return default if value is None else str(value).strip()


# True unless a setting is off/false/0/no.
def switch(name: str, default: str = "on") -> bool:
    return setting(name, default).lower() not in ("off", "false", "0", "no")


# ---------- analysis services ----------

# ---------- stand-ins when AI is off ----------

# OCR that reads nothing (no key).
class NoAIOCR:
    # Empty text.
    def extract_text(self, image):
        return OCRResult(text="", model="none", has_text=False, raw_markdown="")


# Vision that sees nothing (no key).
class NoAIVision:
    # No objects, uncertain.
    def analyze_image(self, image):
        return VisionResult(objects=[], caption="", model="none", uncertain=True)


# No search vectors (no Gemini key).
class NoAIEmbedding:
    available = False  # the pipeline then saves frames without a search vector instead of failing them

    # Never used.
    def embed_frame(self, ocr_text=None, objects=None, caption=None):
        return None  # Never reached: empty metadata skips embedding.

    # Search by meaning is off without the key.
    def embed_query(self, query):
        raise RuntimeError("No embedding service without a Gemini key.")


# True with a Gemini key and AI analysis on (captions, objects and search vectors).
def gemini_available() -> bool:
    return switch("MULTIMEDIA_AI_ANALYSIS") and bool(setting("GEMINI_API_KEY", ""))


# True when OCR is on.
def ocr_available() -> bool:
    return switch("MULTIMEDIA_AI_ANALYSIS") and switch("MULTIMEDIA_OCR")



# ---------- analysis services ----------

# Picks the OCR, vision and embedding services. Used by build_live.
def analysis_services():
    """(ocr, vision, embedding, real). Local OCR needs no key; captions/objects and search vectors use the
    Gemini key (GEMINI_API_KEY, the same one the AI backend uses). real is True when any of them is real."""
    ocr = vision = embedding = None
    if ocr_available():
        from processing.ocr_service import OCRService
        ocr = OCRService()
    if gemini_available():
        from processing.embedding_service import EmbeddingService
        from processing.gemini_vision import GeminiVisionService
        vision = GeminiVisionService(setting("GEMINI_API_KEY", ""), setting("GEMINI_MODEL", "") or None,
                                     float(setting("GEMINI_CAPTION_MIN_SECONDS", "5")))
        embedding = EmbeddingService()
        embedding.best_effort = True  # live memory keeps frames even when a search vector fails
    real = ocr is not None or vision is not None
    return ocr or NoAIOCR(), vision or NoAIVision(), embedding or NoAIEmbedding(), real


# ---------- per-session pipeline ----------

# ---------- per-session pipeline ----------

# Used by CombinedLivePipeline and keep_frames.
def redact_before_reading(inner, image):
    """With card blur on (a RedactingRepository), blur cards before the frame goes to OCR or storage."""
    from processing.card_redact import RedactingRepository, redact_cards
    return redact_cards(image)[0] if isinstance(inner.repository, RedactingRepository) else image


# ---------- scenes ----------

# Mean grey difference (0-255) of a 16x12 thumbnail below which two pictures are the same scene. Measured on real
# hand-held phone frames (2026-12-02): the same desk with a hand moving was 5-22 apart, a different view 42-98.
# The duplicate filter's thresholds (hash 6, pixels 12) are much stricter and split one scene into many.
SCENE_DIFFERENCE = 30.0
# While the view stays the same, one reminder frame of the scene is saved at most this often (few frames per
# scene); a changed view is saved as soon as it is seen (the camera is checked every LIVE_SAVE_EVERY_SECONDS).
SCENE_REPEAT_SECONDS = 10.0
_current_scenes: dict[str, dict] = {}   # session_id -> the scene its live pipeline is saving (for keep_frames)
_scenes_lock = threading.Lock()


# A small grey copy used to compare scenes. Used by CombinedLivePipeline and keep_frames.
def scene_thumbnail(image):
    import cv2
    import numpy as np
    grey = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY) if image.ndim == 3 else image
    return cv2.resize(grey, (16, 12), interpolation=cv2.INTER_AREA).astype(np.float32)


# True when the picture is about the same as the scene ({"thumb", "fields"}).
def same_scene(scene, image) -> bool:
    import numpy as np
    return scene is not None and float(np.mean(np.abs(scene_thumbnail(image) - scene["thumb"]))) <= SCENE_DIFFERENCE


# Made by make_runner for each phone session.
class CombinedLivePipeline:
    """What LiveMultimediaRunner calls for every sampled frame."""

    # Keeps the inner pipeline, RAM memory and face blurrer.
    def __init__(self, inner: MultimediaPipeline, memory, blurrer=None, save_every_seconds: float = 15.0,
                 clock=lambda: datetime.now(UTC), background: bool = False):
        self.inner, self.memory, self.blurrer = inner, memory, blurrer
        self.save_every = float(save_every_seconds)
        self.clock = clock
        self.selector = inner.selector  # the runner resets it per session
        self.mocked = inner.mocked
        self._last_save = None
        self.faces_blurred = 0
        # The current scene: its picture and what it was saved with (text, objects, caption, vector).
        self._scene = None
        # background=True (live sessions): a new scene is analyzed and saved on one worker thread, so reading text,
        # the caption and the search vector (seconds) never stop new camera pictures reaching the RAM memory.
        # Without it a saved frame held the camera loop for up to 14 s and answers found no fresh picture.
        self.background = background
        self._saving = threading.Event()

    # Each sampled frame: blur faces, keep in RAM, and every save_every seconds (1 s) look at one:
    # - about the same as the current scene: skipped, except one reminder frame every SCENE_REPEAT_SECONDS, saved
    #   with the scene's description (no AI call); so a scene has few frames and none without a description;
    # - a new scene: saved through the full pipeline (text, caption, objects, vector) as soon as a caption can be
    #   made; otherwise it is tried again on the next frame (1 s later).
    def process_live_frame(self, image, session_id, *, captured_at, source_frame_index, elapsed_ms, dry_run=False):
        if self.blurrer is not None:
            try:
                image, faces = self.blurrer.blur(image)
                self.faces_blurred += faces
            except Exception as error:
                # Fail safe: a frame whose faces could not be checked is never kept or sent anywhere.
                return FrameOutcome(source_frame_index, None, status="failed", error_stage="face_blur",
                                    error_type=type(error).__name__)
        remembered = self.memory.add(session_id, image, captured_at, source_frame_index, elapsed_ms)
        if getattr(remembered, "frozen", False):
            # The phone keeps sending one unchanged picture: saving it again would only store copies.
            return FrameOutcome(source_frame_index, None, selection_reason="frozen_video")
        now = self.clock()
        if self._last_save is not None and (now - self._last_save).total_seconds() < self.save_every:
            return FrameOutcome(source_frame_index, None, selection_reason="kept_in_memory")
        # Cards are blurred before the saved copy is read (OCR) or stored, so a card number is never sent or kept.
        image = redact_before_reading(self.inner, image)
        if self._scene is not None and not dry_run and self._same_scene(image):
            if (now - self._scene["saved_at"]).total_seconds() < SCENE_REPEAT_SECONDS:
                return FrameOutcome(source_frame_index, None, selection_reason="same_scene_skipped")
            return self._save_in_scene(image, session_id, captured_at, source_frame_index, now)
        if self._saving.is_set():
            return FrameOutcome(source_frame_index, None, selection_reason="saving_previous_scene")
        if not getattr(self.inner.vision, "ready", lambda: True)():
            return FrameOutcome(source_frame_index, None, selection_reason="waiting_for_caption")
        if self.background and not dry_run:
            self._saving.set()
            threading.Thread(target=self._save_new_scene, name="aether-live-save", daemon=True,
                             args=(image, session_id, captured_at, source_frame_index, elapsed_ms, now)).start()
            return FrameOutcome(source_frame_index, None, accepted=True, selection_reason="saving", status="queued")
        return self._save_new_scene(image, session_id, captured_at, source_frame_index, elapsed_ms, now, dry_run)

    # Saves a new scene through the full pipeline and makes it the current scene. On the worker thread in live sessions.
    def _save_new_scene(self, image, session_id, captured_at, source_frame_index, elapsed_ms, now, dry_run=False):
        self._saving.set()
        try:
            self.inner.last_saved = None
            outcome = self.inner.process_live_frame(image, session_id, captured_at=captured_at,
                                                    source_frame_index=source_frame_index, elapsed_ms=elapsed_ms,
                                                    dry_run=dry_run)
            if outcome.frame_id:
                self._last_save = now
                if self.inner.last_saved is not None:
                    self._scene = {"thumb": scene_thumbnail(image), "fields": self.inner.last_saved, "saved_at": now}
                    with _scenes_lock:
                        _current_scenes[str(session_id)] = self._scene
            elif outcome.status == "failed":
                log.warning("Live frame not saved (%s at %s)", outcome.error_type, outcome.error_stage)
            return outcome
        except Exception as error:  # the worker must never die silently with the flag set
            log.error("Live frame save crashed (%s)", type(error).__name__)
            return FrameOutcome(source_frame_index, None, status="failed", error_type=type(error).__name__)
        finally:
            self._saving.clear()

    # True when the picture is about the same as the current scene (and sharp enough to keep).
    def _same_scene(self, image) -> bool:
        from processing.quality_filter import evaluate_quality
        try:
            if evaluate_quality(image, self.selector.sharpness_threshold).is_blurry:
                return False  # a blurry frame is not saved at all (the full pipeline rejects it)
            return same_scene(self._scene, image)
        except Exception:
            return False

    # Saves a frame of the current scene with the scene's description. Used by process_live_frame.
    def _save_in_scene(self, image, session_id, captured_at, source_frame_index, now):
        outcome = FrameOutcome(source_frame_index, None, accepted=True, selection_reason="same_scene")
        try:
            identifier = self.inner.repository.save_frame(session_id, captured_at, image,
                                                          source_frame_index=source_frame_index, **self._scene["fields"])
        except Exception as error:
            outcome.status, outcome.error_stage, outcome.error_type = "failed", "storage", type(error).__name__
            return outcome
        outcome.frame_id, outcome.status = str(identifier), "saved"
        self._last_save = self._scene["saved_at"] = now
        return outcome


# Called by POST /api/v1/frames/keep (api/routes.py).
def keep_frames(inner: MultimediaPipeline, frames) -> list[str]:
    """Analyze and save frames an answer used, under their memory frame_id (no duplicate/blur filter:
    the answer already relied on them). An AI failure stores empty metadata rather than losing the image."""
    from database.errors import DuplicateFrameError
    saved = []
    for item in frames:
        image = redact_before_reading(inner, item.frame)
        # A frame of the scene the live memory is saving gets that scene's description (no AI call), so an
        # answer's frame is never stored as "not described" next to described frames of the same view.
        with _scenes_lock:
            scene = _current_scenes.get(str(item.session_id))
        analysis = dict(scene["fields"]) if same_scene(scene, image) else _analyze_kept_frame(inner, image)
        try:
            inner.repository.save_frame(item.session_id, item.captured_at, image, **analysis,
                                        frame_id=item.frame_id, source_frame_index=item.frame_index)
            saved.append(str(item.frame_id))
        except DuplicateFrameError:
            saved.append(str(item.frame_id))
        except Exception as error:
            log.error("Kept frame %s was not saved (%s)", item.frame_id, type(error).__name__)
    return saved


# Used by keep_frames.
def _analyze_kept_frame(inner: MultimediaPipeline, image) -> dict:
    """Text, objects, caption and search vector for one kept frame. A step that fails is logged and left empty."""
    from processing.caption_service import get_caption
    from processing.embedding_service import build_frame_description
    text, objects, caption, vector, model = "", [], "", None, None
    try:
        text = inner.ocr.extract_text(image).text
    except Exception as error:
        log.warning("Kept frame without OCR (%s)", type(error).__name__)
    try:
        vision = inner.vision.analyze_image(image)
        objects, caption = list(vision.objects), get_caption(vision)
    except Exception as error:
        log.warning("Kept frame without vision (%s)", type(error).__name__)
    if build_frame_description(text, objects, caption):  # nothing to search for, so no vector
        try:
            result = inner.embedding.embed_frame(ocr_text=text, objects=objects, caption=caption)
            if result is not None:
                vector, model = result.embedding, result.model
        except Exception as error:
            log.warning("Kept frame without embedding (%s)", type(error).__name__)
    return {"ocr_text": text, "objects": objects, "caption": caption, "embedding": vector, "embedding_model": model}


# ---------- automatic start/stop ----------

# ---------- automatic start/stop ----------

# Used by LiveIngestManager.poll_once.
def live_sessions(api_url: str | None = None, timeout: float = 2.0) -> set[UUID]:
    """Session IDs whose `live/<id>` stream is publishing in MediaMTX (API enabled by npm start)."""
    base = (api_url or setting("MEDIAMTX_API_URL", "http://127.0.0.1:9997")).rstrip("/")
    with urllib.request.urlopen(f"{base}/v3/paths/list?itemsPerPage=1000", timeout=timeout) as response:
        items = json.load(response).get("items") or []
    sessions = set()
    for item in items:
        match = LIVE_PATH.match(str(item.get("name", "")))
        if match and item.get("ready"):
            try:
                sessions.add(UUID(match.group(1)))
            except ValueError:
                pass
    return sessions


# Started by api/main.py at startup.
class LiveIngestManager:
    """Polls MediaMTX; one LiveMultimediaRunner per publishing session, stopped when the stream ends."""

    # Keeps how to make runners and how often to poll.
    def __init__(self, make_runner, poll_seconds: float = 2.0, list_sessions=live_sessions):
        self.make_runner, self.poll_seconds, self.list_sessions = make_runner, poll_seconds, list_sessions
        self.active = {}
        self.mediamtx_reachable = False
        self._stop = threading.Event()
        self._thread = None

    # True while a runner's thread is alive.
    @staticmethod
    def _running(runner) -> bool:
        thread = getattr(runner, "_coordinator", None)
        return thread is not None and thread.is_alive()

    # Starts a runner for each new stream, stops it when the stream ends.
    def poll_once(self):
        try:
            live = self.list_sessions()
            self.mediamtx_reachable = True
        except Exception:
            self.mediamtx_reachable = False
            live = set()
        for session_id, runner in list(self.active.items()):
            if not self._running(runner):
                del self.active[session_id]  # finished or failed: restarted below if still live
            elif session_id not in live:
                runner.stop("stream_ended")
        for session_id in live - set(self.active):
            try:
                self.active[session_id] = self.make_runner(session_id).start()
                log.info("Session %s: live ingestion started", session_id)
            except Exception as error:
                log.error("Session %s: live ingestion could not start (%s)", session_id, type(error).__name__)

    # Polls every 2 s until stopped.
    def _loop(self):
        while not self._stop.is_set():
            self.poll_once()
            self._stop.wait(self.poll_seconds)

    # Starts the watcher thread.
    def start(self):
        self._thread = threading.Thread(target=self._loop, name="aether-live-watcher", daemon=True)
        self._thread.start()
        return self

    # Stops the watcher and every runner (shutdown).
    def stop(self, timeout: float = 10.0):
        self._stop.set()
        # The watcher may be in the middle of poll_once, starting or removing a runner: let it finish first,
        # then stop a fixed list of runners (none can be added after this, and the dict can't change under us).
        if self._thread is not None:
            self._thread.join(timeout)
        runners = list(self.active.values())
        for runner in runners:
            runner.stop("shutdown")
        for runner in runners:
            try:
                runner.wait(timeout)
            except Exception:
                pass


# True -> on, False -> off (startup log).
def _on_off(enabled) -> str:
    return "on" if enabled else "off"


# Called by api/main.py.
def build_live(repository, memory):
    """(manager, inner pipeline) wired from api/.env; the manager is not started yet."""
    from processing.card_redact import RedactingRepository
    from processing.face_blur import FaceBlurrer
    from processing.live_runner import LiveMultimediaRunner
    from processing.live_settings import LiveSettings, StreamSettings
    from processing.live_stream import RTSPFrameSource
    ocr, vision, embedding, real = analysis_services()
    blurrer = FaceBlurrer() if switch("MULTIMEDIA_FACE_BLUR") else None
    # Bank and ID cards are blurred in every saved frame (no AI; MULTIMEDIA_CARD_BLUR=off turns it off).
    cards = switch("MULTIMEDIA_CARD_BLUR")
    if cards:
        repository = RedactingRepository(repository)
    save_every = float(setting("LIVE_SAVE_EVERY_SECONDS", "1"))
    # A phone session runs until Stop; the Task 14 test limits are for the manual runner only.
    live_settings = replace(LiveSettings.from_env(), duration_seconds=86400, max_accepted_frames=10000)
    stream_settings = StreamSettings.from_env()
    keeper = MultimediaPipeline(ocr_service=ocr, vision_service=vision, embedding_service=embedding,
                                repository=repository, mocked=not real)

    # A runner for one phone session.
    def make_runner(session_id):
        inner = MultimediaPipeline(ocr_service=ocr, vision_service=vision, embedding_service=embedding,
                                   repository=repository, mocked=not real)
        pipeline = CombinedLivePipeline(inner, memory, blurrer, save_every, background=True)
        return LiveMultimediaRunner(stream_source=RTSPFrameSource(session_id, settings=stream_settings),
                                    pipeline=pipeline, settings=live_settings, dry_run=False)

    log.info("Live ingestion ready (reading text: %s, captions: %s, search vectors: %s, face blur: %s, "
             "card blur: %s, save every %ss)", _on_off(not isinstance(ocr, NoAIOCR)),
             type(vision).__name__.replace("NoAIVision", "off"), _on_off(not isinstance(embedding, NoAIEmbedding)),
             _on_off(blurrer), _on_off(cards), save_every)
    return LiveIngestManager(make_runner), keeper
