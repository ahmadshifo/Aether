"""Timestamp and resolution regressions; no camera or network required."""
from fractions import Fraction
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from processing.live_settings import StreamSettings
from processing.video_capture import VideoCapture


def _packets(frames):
    """One fake packet per decoded picture."""
    return [Mock(decode=Mock(return_value=[frame])) for frame in frames]


def test_resolution_changes_and_still_scenes_are_decoded_with_new_timestamps():
    frames = [Mock(pts=i, time_base=Fraction(1, 15), to_ndarray=Mock(return_value=np.full(shape, 80, np.uint8)))
              for i, shape in [(1, (320, 240, 3)), (1, (320, 240, 3)), (2, (640, 480, 3)),
                               (3, (640, 480, 3)), (4, (1280, 720, 3))]]
    container = Mock(streams=SimpleNamespace(video=[SimpleNamespace(thread_type=None)]), demux=Mock(return_value=iter(_packets(frames))))
    with patch("av.open", return_value=container) as opened:
        capture = VideoCapture("rtsp://private", StreamSettings())
    assert opened.call_args.kwargs == {"options": {"rtsp_transport": "tcp"}, "timeout": (20, 10)}
    assert [capture.read()[1].shape for _ in range(4)] == [(320, 240, 3), (640, 480, 3), (640, 480, 3), (1280, 720, 3)]
    frames[1].to_ndarray.assert_not_called()  # retransmission is not a new picture
    assert capture.read() == (False, None)
    capture.release()
    container.close.assert_called_once()


def test_repeated_timestamp_cannot_keep_a_reader_alive_forever():
    frame = Mock(pts=1, time_base=Fraction(1, 15), to_ndarray=Mock(return_value=np.zeros((20, 20, 3))))
    container = Mock(streams=SimpleNamespace(video=[SimpleNamespace()]), demux=Mock(return_value=iter(_packets([frame] * 5))))
    with patch("av.open", return_value=container):
        capture = VideoCapture("private", StreamSettings(read_timeout_seconds=1))
    capture.read()
    import pytest
    with patch("processing.video_capture.time.monotonic", side_effect=[0, .5, 2]), pytest.raises(TimeoutError):
        capture.read()
    capture.release()


def _vp8_joined_mid_stream(folder):
    """A real VP8 file that starts after its first key frame, like a reader joining a live phone stream."""
    import av
    full, cut = folder / "full.webm", folder / "cut.webm"
    out = av.open(str(full), "w")
    stream = out.add_stream("libvpx", rate=15)
    stream.width, stream.height, stream.pix_fmt = 160, 120, "yuv420p"
    for i in range(30):
        image = np.full((120, 160, 3), (i * 8) % 255, np.uint8)
        for packet in stream.encode(av.VideoFrame.from_ndarray(image, format="bgr24")):
            out.mux(packet)
    for packet in stream.encode():
        out.mux(packet)
    out.close()
    source = av.open(str(full))
    video = source.streams.video[0]
    packets = [packet for packet in source.demux(video) if packet.size]
    target = av.open(str(cut), "w")
    copy = target.add_stream_from_template(video)
    first_key = next(i for i, packet in enumerate(packets) if i and packet.is_keyframe)
    for packet in packets[1:]:  # drop the opening key frame: the first packets can't be decoded yet
        packet.stream = copy
        target.mux(packet)
    target.close()
    source.close()
    return cut, first_key


def test_a_stream_joined_mid_way_waits_for_the_next_key_frame_instead_of_failing(tmp_path):
    cut, _ = _vp8_joined_mid_stream(tmp_path)
    capture = VideoCapture(str(cut), StreamSettings())
    ok, image = capture.read()  # before the fix: InvalidDataError on the first packet, and the reader died
    assert ok and image.shape == (120, 160, 3)
    assert capture.read()[0]  # and it keeps reading after that
    capture.release()
