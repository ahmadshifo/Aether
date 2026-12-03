"""Short-term frame memory in the multimedia server's RAM (not the phone, not the database).

Live sessions keep only their recent useful frames (blurred, JPEG-compressed) for `window_seconds`.
Nothing here is analyzed by AI or written to MySQL/RustFS. A frame is stored permanently only when
the AI backend reports it as evidence for an answer (POST /api/v1/frames/keep). Everything else is
forgotten automatically; a service restart also forgets it.
"""

import threading
from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import cv2
import numpy as np

from .image_utils import encode_jpeg

# Mean grey-level change (0-255) between two small thumbnails below which the camera saw the same view.
# A still or covered camera makes the video repeat one frame exactly; real changes are far above this.
DUPLICATE_DIFFERENCE = 2.0
# Mean grey level (0-255) below which a frame shows almost nothing (lens covered, phone face down).
DARK_BRIGHTNESS = 30.0
# A working camera never gives the exact same picture for long: sensor noise changes it a little every frame.
# Exactly the same picture for this many seconds means the video froze (the phone keeps sending its last frame).
FROZEN_SECONDS = 5.0


# A small copy for frozen-picture checks.
def _thumbnail(image: np.ndarray) -> np.ndarray:
    if image.ndim == 3:
        image = cv2.cvtColor(image, cv2.COLOR_BGRA2GRAY if image.shape[2] == 4 else cv2.COLOR_BGR2GRAY)
    return cv2.resize(image, (32, 18), interpolation=cv2.INTER_AREA).astype(np.float32)


# ---------- RAM memory ----------

# One recent picture kept in RAM (2 minutes).
@dataclass(frozen=True)
class MemoryFrame:
    frame_id: UUID
    session_id: UUID
    captured_at: datetime
    frame_index: int
    timestamp_ms: float
    jpeg: bytes = field(repr=False)
    # Same shape as stored records, so search and API code can treat both alike.
    caption: str = ""
    ocr_text: str = ""
    objects: tuple = ()
    brightness: float = 255.0
    signature: np.ndarray | None = field(default=None, repr=False, compare=False)
    identical_since: datetime | None = None  # start of the current run of exactly identical pictures
    first_seen: datetime | None = None  # when this view first appeared (captured_at moves on while it repeats)

    # True for an almost black picture.
    @property
    def too_dark(self) -> bool:
        return self.brightness < DARK_BRIGHTNESS

    # True when the picture has not changed for a while.
    @property
    def frozen(self) -> bool:
        return self.identical_since is not None and (self.captured_at - self.identical_since).total_seconds() >= FROZEN_SECONDS

    # The picture.
    @property
    def frame(self) -> np.ndarray:
        return cv2.imdecode(np.frombuffer(self.jpeg, np.uint8), cv2.IMREAD_COLOR)

    # Its index in the stream.
    @property
    def source_frame_index(self) -> int:
        return self.frame_index

    # Its time in the stream.
    @property
    def video_timestamp_ms(self) -> int:
        return int(self.timestamp_ms)


# The last 2 minutes of pictures per session. Used by live_service and api/routes.py.
class FrameMemory:
    # Keeps the time limit.
    def __init__(self, window_seconds: float = 120.0, max_per_session: int = 150,
                 clock=lambda: datetime.now(UTC)):
        self.window = timedelta(seconds=window_seconds)
        self.max_per_session = int(max_per_session)
        self.clock = clock
        self._sessions: dict[UUID, deque] = {}
        self._lock = threading.Lock()

    # Drops pictures older than 2 minutes.
    def _prune(self, now):
        cutoff = now - self.window
        for session_id in list(self._sessions):
            frames = self._sessions[session_id]
            while frames and frames[0].captured_at < cutoff:
                frames.popleft()
            if not frames:
                del self._sessions[session_id]

    # Adds a picture. Called for every sampled frame.
    def add(self, session_id, image: np.ndarray, captured_at: datetime, frame_index: int = 0,
            timestamp_ms: float = 0.0) -> MemoryFrame:
        captured_at = datetime.fromisoformat(captured_at) if isinstance(captured_at, str) else captured_at
        captured_at, session_id = captured_at.astimezone(UTC), UUID(str(session_id))
        thumbnail = _thumbnail(image)
        with self._lock:
            self._prune(self.clock())
            frames = self._sessions.setdefault(session_id, deque(maxlen=self.max_per_session))
            last = frames[-1] if frames else None
            if (last is not None and last.signature is not None
                    and float(np.abs(thumbnail - last.signature).mean()) < DUPLICATE_DIFFERENCE):
                # Track repeated pictures without retimestamping an old JPEG or
                # reusing an ID already archived in RustFS. Even a small change
                # (a word on a sign) belongs to the newly captured pixels.
                # Decoders can output identical pixels for a still scene. An
                # advancing source sequence (validated against media PTS) is live.
                advanced = frame_index > 0 and frame_index > last.frame_index
                exact = not advanced and bool(np.array_equal(thumbnail, last.signature))
                identical_since = (last.identical_since or last.captured_at) if exact else None
                first_seen = last.first_seen or last.captured_at
            else:
                identical_since, first_seen = None, captured_at
            item = MemoryFrame(uuid4(), session_id, captured_at, int(frame_index), float(timestamp_ms),
                               encode_jpeg(image), brightness=float(thumbnail.mean()), signature=thumbnail,
                               identical_since=identical_since, first_seen=first_seen)
            frames.append(item)
        return item

    def frames(self, session_id, since: datetime | None = None) -> list[MemoryFrame]:
        """Newest first."""
        with self._lock:
            self._prune(self.clock())
            items = list(self._sessions.get(UUID(str(session_id)), ()))
        if since is not None:
            items = [item for item in items if item.captured_at >= since]
        return items[::-1]

    def state(self, session_id) -> dict:
        """How the live camera is doing, for the dashboard's alerts. Times are None when they don't apply:
        last_frame_at: the newest picture (None: nothing in the last 2 minutes),
        dark_since: start of the current run of too-dark pictures (lens covered, phone face down),
        frozen_since: start of the current run of exactly identical pictures, once it counts as frozen."""
        items = self.frames(session_id)  # newest first
        if not items:
            return {"last_frame_at": None, "dark_since": None, "frozen_since": None}
        newest = items[0]
        dark_since = None
        for item in items:
            if not item.too_dark:
                break
            dark_since = item.first_seen or item.captured_at
        return {"last_frame_at": newest.captured_at, "dark_since": dark_since,
                "frozen_since": newest.identical_since if newest.frozen else None}

    # One picture by ID.
    def get(self, frame_id) -> MemoryFrame | None:
        frame_id = UUID(str(frame_id))
        with self._lock:
            self._prune(self.clock())
            for frames in self._sessions.values():
                for item in frames:
                    if item.frame_id == frame_id:
                        return item
        return None

    # How many pictures a session has.
    def count(self) -> int:
        with self._lock:
            self._prune(self.clock())
            return sum(len(frames) for frames in self._sessions.values())
