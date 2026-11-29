"""RTSP decoding with per-frame dimensions and timestamps, inside the killable worker."""

import time


class VideoCapture:
    def __init__(self, url, settings):
        import av
        self.container = av.open(url, options={"rtsp_transport": "tcp"},
                                 timeout=(settings.open_timeout_seconds, settings.read_timeout_seconds))
        self.timeout = settings.read_timeout_seconds
        self.last_pts = None
        try:
            video = self.container.streams.video[0]
            video.thread_type = "SLICE"
            self.frames = iter(self.container.decode(video))
        except Exception:
            self.container.close()
            raise

    def read(self):
        deadline = time.monotonic() + self.timeout
        for frame in self.frames:
            # New transport packets containing the same old presentation time
            # are not a fresh camera picture. The outer process has a watchdog
            # as well, so a peer cannot keep this loop alive indefinitely.
            if time.monotonic() >= deadline:
                raise TimeoutError("No advancing video timestamp")
            pts = frame.pts * frame.time_base if frame.pts is not None and frame.time_base else None
            if pts is not None and self.last_pts is not None and pts <= self.last_pts:
                continue
            self.last_pts = pts
            # Unlike OpenCV VideoCapture, this allocates for this frame's actual
            # size when WebRTC changes resolution during network adaptation.
            return True, frame.to_ndarray(format="bgr24")
        return False, None

    def release(self):
        self.container.close()
