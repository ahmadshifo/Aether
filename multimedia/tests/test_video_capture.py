"""Timestamp and resolution regressions; no camera or network required."""
from fractions import Fraction
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from processing.live_settings import StreamSettings
from processing.video_capture import VideoCapture


def test_resolution_changes_and_still_scenes_are_decoded_with_new_timestamps():
    frames = [Mock(pts=i, time_base=Fraction(1, 15), to_ndarray=Mock(return_value=np.full(shape, 80, np.uint8)))
              for i, shape in [(1, (320, 240, 3)), (1, (320, 240, 3)), (2, (640, 480, 3)),
                               (3, (640, 480, 3)), (4, (1280, 720, 3))]]
    container = Mock(streams=SimpleNamespace(video=[SimpleNamespace(thread_type=None)]), decode=Mock(return_value=iter(frames)))
    with patch("av.open", return_value=container) as opened:
        capture = VideoCapture("rtsp://private", StreamSettings())
    assert opened.call_args.kwargs == {"options": {"rtsp_transport": "tcp"}, "timeout": (5, 10)}
    assert [capture.read()[1].shape for _ in range(4)] == [(320, 240, 3), (640, 480, 3), (640, 480, 3), (1280, 720, 3)]
    frames[1].to_ndarray.assert_not_called()  # retransmission is not a new picture
    assert capture.read() == (False, None)
    capture.release()
    container.close.assert_called_once()


def test_repeated_timestamp_cannot_keep_a_reader_alive_forever():
    frame = Mock(pts=1, time_base=Fraction(1, 15), to_ndarray=Mock(return_value=np.zeros((20, 20, 3))))
    container = Mock(streams=SimpleNamespace(video=[SimpleNamespace()]), decode=Mock(return_value=iter([frame] * 5)))
    with patch("av.open", return_value=container):
        capture = VideoCapture("private", StreamSettings(read_timeout_seconds=1))
    capture.read()
    import pytest
    with patch("processing.video_capture.time.monotonic", side_effect=[0, .5, 2]), pytest.raises(TimeoutError):
        capture.read()
    capture.release()
