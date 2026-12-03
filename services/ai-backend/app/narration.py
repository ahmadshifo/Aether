"""Member 2: live narration ("start narration"): short unprompted notes about what is new ahead.

While narration is on, the phone asks POST /api/v1/narration every few seconds. The backend takes the newest
live camera frame (faces already blurred by the multimedia service, nothing is saved), and only when the
scene has changed asks Gemini for ONE short new thing worth saying while walking: hazards first ("Stairs going
down ahead"), then signs and text ("A sign on the right says EXIT"), then landmarks ("An open door on your
left"). Gemini is told what was already said, and repeats are dropped here too, so a still scene stays quiet.

The phone checks every second. Each check compares the newest picture with the last one looked at (a tiny
thumbnail, no AI): about the same view is dropped. Only a changed view is sent to Gemini, at most every
MIN_SECONDS_BETWEEN per session and never right after an obstacle warning (the daily quota is shared with answers). The phone stops narration after 10 minutes or on "stop narration".
Never says a way is safe; never says who a person is.
"""

import base64
import io
import json
import logging
import re
import threading
import time
import uuid
from collections import deque
from datetime import UTC, datetime
from typing import Literal

import numpy as np
from fastapi import APIRouter, Depends, Request
from PIL import Image
from pydantic import BaseModel, ConfigDict

from app import obstacle, vision_provider
from app.auth import signed_in_user_id
from app.memory_client import MemoryClient, MemoryUnavailable
from app.routes import _check_session_owner
from app.vision_provider import VisionUnavailable

log = logging.getLogger("ai.narration")
router = APIRouter(prefix="/api/v1", tags=["narration"])

MIN_SECONDS_BETWEEN = 2.0   # at most one AI look per session every 2 s (the phone checks every second)
FRESH_SECONDS = 3.0         # only a frame from the last 3 s counts as "now"
# Mean brightness change (0-255) of a 16x16 thumbnail that counts as a new view, compared with the last view the
# AI looked at: the same level the memory uses for "same scene" (real hand-held frames: same view 5-22, new view
# 42-98). Small hand movements are dropped; a real change, or a slow drift that adds up, gets one AI look.
SCENE_CHANGE = 30.0
REMEMBERED = 6              # how many said lines are remembered per session (to avoid repeats)

LANGUAGE_NAMES = {"en": "English", "ar": "Arabic (simple Modern Standard Arabic)", "fr": "French"}

PROMPT = """You narrate for a blind person walking with a phone camera held in front of them.
Look at the picture and say ONLY one thing that is new and useful, compared with what you already said
(listed below). Priority:
1. Something in the way or a change in the ground: stairs, a step, a curb, a hole, an obstacle, a door edge,
   a car or bicycle, a person very close.
2. A sign or short text worth reading (read it word for word, briefly).
3. A landmark for orientation: a door, a corridor, a turn, a crossing, an elevator, a counter.
Rules: one short sentence, at most 10 words, in {language}, saying where it is (ahead, on the left, on the
right). Never say a way is safe, clear or free. Faces are blurred on purpose: never say who a person is.
If nothing important is new, or the picture is dark, blurry or unclear, return an empty "say"."""

SCHEMA = {
    "type": "OBJECT",
    "properties": {"say": {"type": "STRING"}, "kind": {"type": "STRING", "enum": ["hazard", "text", "landmark", "none"]}},
    "required": ["say", "kind"],
}

UNSAFE_WORDS = ("safe", "path is clear", "way is clear", "all clear", "sûr", "sans danger", "dégagé", "آمن")

_lock = threading.Lock()
_sessions: dict[str, dict] = {}   # session_id -> {"look": monotonic, "thumb": array, "said": deque}


# ---------- helpers ----------

# A 16x16 grey thumbnail, to notice when the view changed. Used by run().
def thumbnail(jpeg: bytes) -> np.ndarray:
    with Image.open(io.BytesIO(jpeg), formats=("JPEG",)) as image:
        return np.asarray(image.convert("L").resize((16, 16)), dtype=np.float32)


# True when the view changed enough to be worth a new look. Used by run().
def scene_changed(before: np.ndarray | None, after: np.ndarray) -> bool:
    return before is None or float(np.mean(np.abs(before - after))) >= SCENE_CHANGE


# Lower-case words of a sentence, for comparing. Used by is_repeat.
def _words(text: str) -> set[str]:
    return {word for word in re.findall(r"\w+", text.lower()) if len(word) > 2}


# True when a new line says nearly the same as one already said. Used by run().
def is_repeat(text: str, said) -> bool:
    new = _words(text)
    for old in said:
        before = _words(old)
        if new and before and len(new & before) / len(new | before) >= 0.6:
            return True
    return False


# Cleans what Gemini wrote; blank when it is unusable or claims safety. Used by parse_response.
def clean(text: str) -> str:
    text = " ".join(str(text or "").split()).strip(" \"'")
    if not text or len(text) > 140 or any(word in text.lower() for word in UNSAFE_WORDS):
        return ""
    return text if text[-1] in ".!?؟" else text + "."


# The Gemini request: what was said already, then the picture. Used by look().
def build_request(jpeg: bytes, language: str, said: list[str], thinking: bool = True) -> dict:
    config = {"responseMimeType": "application/json", "responseSchema": SCHEMA, "temperature": 0.2, "maxOutputTokens": 80}
    if thinking:
        config["thinkingConfig"] = {"thinkingLevel": "minimal"}
    already = "\n".join(f"- {line}" for line in said) or "- (nothing yet)"
    return {"systemInstruction": {"parts": [{"text": PROMPT.format(language=LANGUAGE_NAMES[language])}]},
            "contents": [{"role": "user", "parts": [
                {"text": f"Already said:\n{already}\n\nThe picture, taken just now:"},
                {"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(jpeg).decode("ascii")}}]}],
            "generationConfig": config}


# Reads Gemini's reply: the sentence to say, or "". Used by look().
def parse_response(reply: dict) -> str:
    try:
        parts = reply["candidates"][0]["content"]["parts"]
        data = json.loads("".join(part.get("text", "") for part in parts if not part.get("thought")))
    except (KeyError, IndexError, TypeError, ValueError):
        return ""
    return "" if data.get("kind") == "none" else clean(data.get("say", ""))


# One Gemini look at the picture. Used by run().
def look(jpeg: bytes, language: str, said: list[str]) -> str:
    return vision_provider.generate(lambda thinking: build_request(jpeg, language, said, thinking), parse_response)


# The newest live frame from the last few seconds, or None. Used by run().
def newest_frame(memory: MemoryClient, session_id: str, now: datetime) -> dict | None:
    best = None
    for frame in memory.search(session_id, "what is ahead", "latest", 3):
        try:
            taken = datetime.fromisoformat(str(frame["captured_at"]).replace("Z", "+00:00"))
        except (KeyError, ValueError):
            continue
        if (now - taken).total_seconds() <= FRESH_SECONDS and (best is None or taken > best[0]):
            best = (taken, frame)
    return best[1] if best else None


# One narration step for a session (kept apart from the route so tests can pass a fake memory and clock).
def run(session_id: str, user_id: str, language: str, memory, clock=time.monotonic) -> dict:
    """{"say": sentence or None, "reason": said | too_soon | no_frame | same_scene | nothing_new | quota | no_ai | offline}."""
    if not vision_provider.configured():
        return {"say": None, "reason": "no_ai"}
    now = clock()
    with _lock:
        state = _sessions.setdefault(session_id, {"look": -1e9, "thumb": None, "said": deque(maxlen=REMEMBERED)})
    # 1. The newest picture, compared with the last one looked at: costs no AI call.
    try:
        frame = newest_frame(memory, session_id, datetime.now(UTC))
        jpeg = memory.image(frame["frame_id"]) if frame else None
    except MemoryUnavailable as error:
        log.warning("Narration frame unavailable: %s", error)
        return {"say": None, "reason": "offline"}
    if not jpeg:
        return {"say": None, "reason": "no_frame"}
    try:
        thumb = thumbnail(jpeg)
    except Exception:
        return {"say": None, "reason": "no_frame"}
    with _lock:
        # 2. About the same view as last time: dropped (nothing new to say).
        if not scene_changed(state["thumb"], thumb):
            return {"say": None, "reason": "same_scene"}
        # 3. A new view, but the AI looked less than 2 s ago, or an obstacle warning just used it (same daily
        # quota): wait. The view is not marked as seen, so the next check (1 s later) can still look at it.
        if now - state["look"] < MIN_SECONDS_BETWEEN or now - obstacle._last_call.get(user_id, -1e9) < MIN_SECONDS_BETWEEN:
            return {"say": None, "reason": "too_soon"}
        state["thumb"], state["look"] = thumb, now
        said = list(state["said"])
    try:
        text = look(jpeg, language, said)
    except VisionUnavailable as error:
        log.warning("Narration look unavailable: %s", error)
        return {"say": None, "reason": "quota" if error.reason == "quota" else "offline"}
    if not text or is_repeat(text, said):
        return {"say": None, "reason": "nothing_new"}
    with _lock:
        state["said"].append(text)
    return {"say": text, "reason": "said"}


# ---------- routes ----------

# Body of POST /narration, sent by the phone every few seconds while narration is on.
class NarrationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: uuid.UUID
    language: Literal["en", "ar", "fr"]


# POST /api/v1/narration: one new thing to say, or nothing (phone's controller.ts narration loop).
@router.post("/narration")
def narrate(body: NarrationRequest, request: Request, user_id: str = Depends(signed_in_user_id)) -> dict:
    _check_session_owner(str(body.session_id), user_id)
    return run(str(body.session_id), user_id, body.language, MemoryClient(request.headers.get("cookie")))


# DELETE /api/v1/narration/{session_id}: forget what was said (the phone calls it when narration stops).
@router.delete("/narration/{session_id}", status_code=204)
def narration_stop(session_id: uuid.UUID, user_id: str = Depends(signed_in_user_id)) -> None:
    _check_session_owner(str(session_id), user_id)
    with _lock:
        _sessions.pop(str(session_id), None)
