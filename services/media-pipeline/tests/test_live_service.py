"""Offline tests for automatic live ingestion: face blur + RAM memory + periodic saving + keep.
Uses ahmadshifo's MultimediaPipeline with the no-AI services and a fake repository; no network."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import UUID, uuid4

import cv2
import numpy as np

from api.routes import merge_live_frames
from processing.frame_memory import FrameMemory
from processing.live_service import (CombinedLivePipeline, LiveIngestManager, NoAIEmbedding, NoAIOCR, NoAIVision,
                                     keep_frames)
from processing.pipeline import MultimediaPipeline

NOW = datetime(2026, 11, 8, 12, 0, tzinfo=UTC)
SESSION = UUID("550e8400-e29b-41d4-a716-446655440000")


def scene(seed):
    image = np.random.default_rng(seed).integers(0, 255, (18, 24, 3), dtype=np.uint8)
    return cv2.resize(image, (320, 240), interpolation=cv2.INTER_NEAREST)


class FakeRepository:
    retention_hours = 24

    def __init__(self):
        self.saved = []

    def save_frame(self, session_id, captured_at, image, **fields):
        frame_id = fields.get("frame_id") or uuid4()
        self.saved.append(SimpleNamespace(session_id=session_id, captured_at=captured_at, image=image, **fields))
        return frame_id


class Clock:
    def __init__(self):
        self.now = NOW

    def __call__(self):
        return self.now


def pipeline(repository, memory, blurrer=None, save_every=15):
    inner = MultimediaPipeline(ocr_service=NoAIOCR(), vision_service=NoAIVision(), embedding_service=NoAIEmbedding(),
                               repository=repository, mocked=True)
    clock = Clock()
    return CombinedLivePipeline(inner, memory, blurrer, save_every, clock=clock), clock


def feed(combined, clock, image, index, seconds):
    clock.now = NOW + timedelta(seconds=seconds)
    return combined.process_live_frame(image, SESSION, captured_at=clock.now, source_frame_index=index,
                                       elapsed_ms=seconds * 1000)


def test_every_frame_is_remembered_but_only_one_per_interval_is_saved():
    repository, memory = FakeRepository(), FrameMemory(clock=lambda: NOW + timedelta(seconds=30))
    combined, clock = pipeline(repository, memory)
    outcomes = [feed(combined, clock, scene(i), i, i) for i in range(20)]
    assert len(memory.frames(SESSION)) == 20
    assert [o.status for o in outcomes].count("saved") == 2  # at 0 s and 15 s
    assert outcomes[1].selection_reason == "kept_in_memory"
    saved = repository.saved[0]
    assert (saved.ocr_text, saved.caption, saved.objects, saved.embedding) == ("", "", [], None)  # nothing invented


class FakeBlurrer:
    def __init__(self, fail=False):
        self.fail = fail

    def blur(self, image):
        if self.fail:
            raise RuntimeError("detector crashed")
        hidden = image.copy()
        hidden[:60, :80] = 0  # one "face" region; the rest stays sharp enough for the frame selector
        return hidden, 2


def test_saved_and_remembered_images_are_the_blurred_ones():
    repository, memory = FakeRepository(), FrameMemory(clock=lambda: NOW)
    combined, clock = pipeline(repository, memory, FakeBlurrer())
    feed(combined, clock, scene(1), 0, 0)
    assert combined.faces_blurred == 2
    assert repository.saved[0].image[:60, :80].max() == 0
    assert memory.frames(SESSION)[0].frame[:56, :76].max() < 40  # JPEG keeps the hidden region dark


def test_frame_is_dropped_everywhere_when_face_blur_fails():
    repository, memory = FakeRepository(), FrameMemory(clock=lambda: NOW)
    combined, clock = pipeline(repository, memory, FakeBlurrer(fail=True))
    outcome = feed(combined, clock, scene(1), 0, 0)
    assert outcome.status == "failed" and outcome.error_stage == "face_blur"
    assert memory.frames(SESSION) == [] and repository.saved == []


def test_keep_saves_answer_frames_under_their_memory_id():
    repository, memory = FakeRepository(), FrameMemory(clock=lambda: NOW)
    combined, _ = pipeline(repository, memory)
    item = memory.add(SESSION, scene(3), NOW, 7, 7000)
    assert keep_frames(combined.inner, [item]) == [str(item.frame_id)]
    assert repository.saved[0].frame_id == item.frame_id and repository.saved[0].source_frame_index == 7


def test_watcher_starts_and_stops_runners_with_the_stream():
    live, started = {SESSION}, []

    class Runner:
        def __init__(self, session_id):
            self._coordinator = SimpleNamespace(is_alive=lambda: not self.stopped)
            self.stopped = False
            started.append(self)

        def start(self):
            return self

        def stop(self, reason):
            self.stopped = True

    manager = LiveIngestManager(Runner, list_sessions=lambda: set(live))
    manager.poll_once()
    manager.poll_once()
    assert len(started) == 1 and list(manager.active) == [SESSION]
    live.clear()
    manager.poll_once()
    assert started[0].stopped
    manager.poll_once()
    assert manager.active == {}


def test_watcher_survives_mediamtx_being_down():
    def down():
        raise OSError("refused")
    manager = LiveIngestManager(lambda s: None, list_sessions=down)
    manager.poll_once()
    assert manager.mediamtx_reachable is False and manager.active == {}


def stored(seconds_ago, text):
    stamp = (NOW - timedelta(seconds=seconds_ago)).isoformat().replace("+00:00", "Z")
    frame_id = uuid4()
    return {"frame_id": str(frame_id), "session_id": str(SESSION), "timestamp": stamp, "captured_at": stamp,
            "image_url": f"/api/v1/frames/{frame_id}/image", "caption": text, "ocr_text": text, "objects": [],
            "relevance_score": 0.9}


def test_latest_merges_live_frames_newest_first():
    memory = FrameMemory(clock=lambda: NOW)
    for seconds in (9, 4, 1):
        memory.add(SESSION, scene(seconds), NOW - timedelta(seconds=seconds))
    memory.add(uuid4(), scene(99), NOW)  # another phone's frame never leaks
    settings = SimpleNamespace(latest_seconds=10, recent_seconds=120)
    frames = merge_live_frames(memory, [stored(6, "ROOM 205")], SESSION, "latest", 3, NOW, settings)
    assert [f["ocr_text"] for f in frames] == ["", "", "ROOM 205"]
    assert frames[0]["relevance_score"] > frames[1]["relevance_score"] > 0
    assert all(f["session_id"] == str(SESSION) for f in frames)


def test_each_capture_keeps_its_own_pixels_id_and_original_timestamp():
    memory = FrameMemory(clock=lambda: NOW)
    first = memory.add(SESSION, scene(5), NOW - timedelta(seconds=40), 1, 1000)
    for seconds in (30, 20, 10):  # a still camera repeats the same picture
        repeat = memory.add(SESSION, scene(5), NOW - timedelta(seconds=seconds), 50 - seconds, 0)
    frames = memory.frames(SESSION)
    assert len(frames) == 4 and repeat.frame_id != first.frame_id
    assert frames[0].captured_at == NOW - timedelta(seconds=10)  # still counts as the latest view
    assert memory.get(first.frame_id).frame_index == 1
    assert memory.get(first.frame_id).captured_at == NOW - timedelta(seconds=40)
    assert not frames[0].frozen  # still pixels, advancing source timestamp/sequence


def test_a_small_scene_change_does_not_receive_old_jpeg_with_a_new_time():
    memory = FrameMemory(clock=lambda: NOW)
    image = scene(5)
    first = memory.add(SESSION, image, NOW - timedelta(seconds=1), 1)
    changed = image.copy()
    changed[100:110, 100:120] = 255  # small text/sign change below whole-image duplicate threshold
    second = memory.add(SESSION, changed, NOW, 2)
    assert second.jpeg != first.jpeg
    assert second.frame_id != first.frame_id
    assert memory.get(first.frame_id).jpeg == first.jpeg


def test_a_changed_view_is_a_new_frame():
    memory = FrameMemory(clock=lambda: NOW)
    memory.add(SESSION, scene(5), NOW - timedelta(seconds=2))
    memory.add(SESSION, scene(6), NOW - timedelta(seconds=1))
    memory.add(SESSION, scene(5), NOW)  # back to the first view, but not the frame just before
    assert len(memory.frames(SESSION)) == 3


def test_repeats_are_compared_only_within_one_phone():
    memory = FrameMemory(clock=lambda: NOW)
    memory.add(SESSION, scene(5), NOW)
    memory.add(uuid4(), scene(5), NOW)
    assert len(memory.frames(SESSION)) == 1 and memory.count() == 2


def test_almost_black_frames_are_never_evidence():
    memory = FrameMemory(clock=lambda: NOW)
    dark = (scene(7) // 12).astype(np.uint8)  # mean grey about 10 of 255: covered lens
    memory.add(SESSION, scene(8), NOW - timedelta(seconds=3))
    memory.add(SESSION, dark, NOW - timedelta(seconds=1))
    assert memory.frames(SESSION)[0].too_dark and not memory.frames(SESSION)[1].too_dark
    settings = SimpleNamespace(latest_seconds=10, recent_seconds=120)
    for mode in ("latest", "recent"):
        frames = merge_live_frames(memory, [], SESSION, mode, 3, NOW, settings)
        assert [f["frame_id"] for f in frames] == [str(memory.frames(SESSION)[1].frame_id)]


def test_an_exactly_repeated_picture_counts_as_frozen_after_five_seconds():
    memory = FrameMemory(clock=lambda: NOW)
    for seconds in range(10, -1, -1):  # 15 fps of the same frame, sampled once a second
        item = memory.add(SESSION, scene(5), NOW - timedelta(seconds=seconds))
    assert item.frozen
    settings = SimpleNamespace(latest_seconds=10, recent_seconds=120)
    assert merge_live_frames(memory, [], SESSION, "latest", 3, NOW, settings) == []


def test_a_still_but_live_camera_is_not_frozen():
    memory = FrameMemory(clock=lambda: NOW)
    base = scene(5).astype(np.int16)
    for seconds in range(10, -1, -1):  # sensor noise: tiny changes every frame
        noisy = np.clip(base + np.random.default_rng(seconds).integers(-2, 3, base.shape), 0, 255).astype(np.uint8)
        item = memory.add(SESSION, noisy, NOW - timedelta(seconds=seconds))
    assert len(memory.frames(SESSION)) == 11 and not item.frozen
    settings = SimpleNamespace(latest_seconds=10, recent_seconds=120)
    assert len(merge_live_frames(memory, [], SESSION, "latest", 3, NOW, settings)) == 3


def test_a_short_identical_run_is_not_frozen_and_a_new_view_resets_it():
    memory = FrameMemory(clock=lambda: NOW)
    for seconds in (4, 2, 0):
        item = memory.add(SESSION, scene(5), NOW - timedelta(seconds=seconds))
    assert not item.frozen  # 4 seconds is under the limit
    assert not memory.add(SESSION, scene(6), NOW).frozen


def test_frozen_video_is_not_saved_again_every_interval():
    repository, memory = FakeRepository(), FrameMemory(clock=lambda: NOW + timedelta(seconds=60))
    combined, clock = pipeline(repository, memory)
    outcomes = [feed(combined, clock, scene(9), 0, i) for i in range(60)]
    assert len(repository.saved) == 1  # the first picture, before it counted as frozen
    assert outcomes[-1].selection_reason == "frozen_video"


def test_recent_keeps_ranked_stored_matches_first_then_spreads_live_frames():
    memory = FrameMemory(clock=lambda: NOW)
    for seconds in range(100, 0, -10):
        memory.add(SESSION, scene(seconds), NOW - timedelta(seconds=seconds))
    settings = SimpleNamespace(latest_seconds=10, recent_seconds=120)
    frames = merge_live_frames(memory, [stored(50, "PHARMACY")], SESSION, "recent", 4, NOW, settings)
    assert frames[0]["ocr_text"] == "PHARMACY" and len(frames) == 4


def test_live_state_reports_how_long_the_camera_has_been_dark_or_frozen():
    memory = FrameMemory(clock=lambda: NOW)
    assert memory.state(SESSION) == {"last_frame_at": None, "dark_since": None, "frozen_since": None}
    memory.add(SESSION, scene(8), NOW - timedelta(seconds=20))
    for seconds in range(12, -1, -1):  # the same black picture for 12 seconds: covered and still
        memory.add(SESSION, np.zeros((240, 320, 3), np.uint8), NOW - timedelta(seconds=seconds))
    state = memory.state(SESSION)
    assert state["last_frame_at"] == NOW
    assert state["dark_since"] == NOW - timedelta(seconds=12)  # when it went dark, not the latest repeat
    assert state["frozen_since"] == NOW - timedelta(seconds=12)
    memory.add(SESSION, scene(9), NOW)  # the lens is uncovered
    assert memory.state(SESSION)["dark_since"] is None and memory.state(SESSION)["frozen_since"] is None


def test_shutdown_stops_a_runner_the_watcher_starts_during_shutdown():
    import threading
    entered, release, started = threading.Event(), threading.Event(), []

    class Runner:
        def __init__(self, session_id):
            self._coordinator = SimpleNamespace(is_alive=lambda: not self.stopped)
            self.stopped = False
            started.append(self)

        def start(self):
            return self

        def stop(self, reason):
            self.stopped = True

        def wait(self, timeout):
            pass

    def slow_list():  # the watcher is mid-poll when shutdown begins
        entered.set()
        release.wait(5)
        return {SESSION}

    manager = LiveIngestManager(Runner, list_sessions=slow_list, poll_seconds=60).start()
    assert entered.wait(5)
    stopper = threading.Thread(target=manager.stop, kwargs={"timeout": 5})
    stopper.start()
    release.set()  # the poll now starts a runner while stop() is running
    stopper.join(10)
    assert not stopper.is_alive()
    assert len(started) == 1 and started[0].stopped


# ---------- scenes: similar frames share one description (2026-12-02) ----------

class CountingVision:
    """Captions each new scene; ready() follows a simple slot the test opens and closes."""

    def __init__(self):
        self.calls, self.open = 0, True

    def ready(self):
        return self.open

    def analyze_image(self, image):
        from processing.object_detector import VisionResult
        self.calls += 1
        return VisionResult(objects=["door"], caption=f"Scene {self.calls}: a door.", model="test", uncertain=False)


def scene_pipeline(repository, memory, vision):
    inner = MultimediaPipeline(ocr_service=NoAIOCR(), vision_service=vision, embedding_service=NoAIEmbedding(),
                               repository=repository, mocked=True)
    clock = Clock()
    return CombinedLivePipeline(inner, memory, None, 1, clock=clock), clock


def nudged(image, seed):
    """The same scene with a little camera noise (not an exact copy, which would count as frozen video)."""
    noise = np.random.default_rng(seed).integers(-3, 4, image.shape)
    return np.clip(image.astype(int) + noise, 0, 255).astype(np.uint8)


def test_a_still_scene_keeps_few_frames_that_all_share_its_description_without_new_ai_calls():
    repository, vision = FakeRepository(), CountingVision()
    combined, clock = scene_pipeline(repository, FrameMemory(clock=lambda: NOW), vision)
    door = scene(1)
    outcomes = [feed(combined, clock, nudged(door, i), i, i) for i in range(13)]
    assert [o.status for o in outcomes].count("saved") == 2               # the first frame and one reminder at 10 s
    assert [o.selection_reason for o in outcomes if o.status == "saved"] == ["first_frame", "same_scene"]
    assert outcomes[1].selection_reason == "same_scene_skipped"
    assert {saved.caption for saved in repository.saved} == {"Scene 1: a door."}   # none left without a description
    assert all(saved.objects == ["door"] for saved in repository.saved)
    assert vision.calls == 1                                               # one AI call for the whole scene


def test_a_new_scene_waits_for_its_own_caption_instead_of_being_saved_without_one():
    repository, vision = FakeRepository(), CountingVision()
    combined, clock = scene_pipeline(repository, FrameMemory(clock=lambda: NOW), vision)
    feed(combined, clock, scene(1), 0, 0)
    vision.open = False                                                    # the caption limit is reached
    assert feed(combined, clock, scene(2), 1, 2).selection_reason == "waiting_for_caption"
    vision.open = True                                                     # one second later it is allowed
    later = feed(combined, clock, scene(2), 2, 3)
    assert later.status == "saved" and later.selection_reason == "new_scene"
    assert [saved.caption for saved in repository.saved] == ["Scene 1: a door.", "Scene 2: a door."]


def test_a_hand_held_view_that_moves_a_little_stays_one_scene_but_a_new_view_does_not():
    from processing.live_service import SCENE_DIFFERENCE, same_scene, scene_thumbnail
    desk = scene(1)
    shifted = np.roll(desk, 6, axis=1)                    # the camera moved a few pixels sideways
    reference = {"thumb": scene_thumbnail(desk), "fields": {}}
    assert same_scene(reference, nudged(shifted, 3))
    assert not same_scene(reference, scene(2))           # a different view
    assert SCENE_DIFFERENCE == 30.0                       # measured on real phone frames (5-22 same, 42+ new)


def test_an_answer_frame_of_the_current_scene_gets_the_scene_description_not_an_empty_one():
    from processing import live_service
    repository, vision, memory = FakeRepository(), CountingVision(), FrameMemory(clock=lambda: NOW)
    combined, clock = scene_pipeline(repository, memory, vision)
    feed(combined, clock, scene(1), 0, 0)                 # the live memory describes the desk
    vision.open = False                                   # the caption limit is reached
    item = memory.add(SESSION, nudged(scene(1), 9), NOW + timedelta(seconds=1), 1, 1000)
    try:
        keep_frames(combined.inner, [item])
    finally:
        live_service._current_scenes.clear()
    assert repository.saved[-1].caption == "Scene 1: a door." and repository.saved[-1].frame_id == item.frame_id
    assert vision.calls == 1                              # no second AI call for the answer frame


def test_a_changed_view_is_saved_within_a_second():
    repository, vision = FakeRepository(), CountingVision()
    combined, clock = scene_pipeline(repository, FrameMemory(clock=lambda: NOW), vision)
    feed(combined, clock, scene(1), 0, 0)
    assert feed(combined, clock, nudged(scene(1), 1), 1, 1).selection_reason == "same_scene_skipped"
    changed = feed(combined, clock, scene(2), 2, 2)
    assert changed.status == "saved" and changed.selection_reason == "new_scene"


def test_a_slow_caption_never_stops_new_pictures_reaching_the_memory():
    """Live sessions save on a worker thread: while the AI describes one scene, new frames still reach RAM."""
    import threading
    release = threading.Event()

    class SlowVision(CountingVision):
        def analyze_image(self, image):
            release.wait(5)                                   # the caption takes "seconds"
            return super().analyze_image(image)

    repository, vision = FakeRepository(), SlowVision()
    memory = FrameMemory(clock=lambda: NOW + timedelta(seconds=5))
    inner = MultimediaPipeline(ocr_service=NoAIOCR(), vision_service=vision, embedding_service=NoAIEmbedding(),
                               repository=repository, mocked=True)
    clock = Clock()
    combined = CombinedLivePipeline(inner, memory, None, 1, clock=clock, background=True)
    first = feed(combined, clock, scene(1), 0, 0)
    assert first.status == "queued"                           # returned at once, saving on the worker
    busy = [feed(combined, clock, scene(i), i, i) for i in range(2, 5)]
    assert {o.selection_reason for o in busy} == {"saving_previous_scene"}
    assert len(memory.frames(SESSION)) == 4                   # every picture reached the RAM memory meanwhile
    release.set()
    for _ in range(100):
        if repository.saved and not combined._saving.is_set():
            break
        threading.Event().wait(0.02)
    assert [saved.caption for saved in repository.saved] == ["Scene 1: a door."]
