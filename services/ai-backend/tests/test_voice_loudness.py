"""The spoken answer is loud enough: quiet laptop-voice audio is turned up before it reaches the phone (no network).

Run from services/ai-backend:  .venv\\Scripts\\python -m unittest discover tests
"""

import io
import unittest
import wave

import numpy as np

from app.voice import louder


def wav_of(samples: np.ndarray, rate: int = 44100) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes((samples * 32767).astype(np.int16).tobytes())
    return out.getvalue()


def peak(wav: bytes) -> float:
    with wave.open(io.BytesIO(wav)) as w:
        return float(np.abs(np.frombuffer(w.readframes(w.getnframes()), np.int16)).max()) / 32767


class LoudnessTests(unittest.TestCase):
    def test_quiet_speech_is_turned_up_close_to_full_volume(self):
        # The laptop voice measured a peak of 0.24-0.32 (about -10 to -12 dBFS): roughly 3x quieter than it could be.
        quiet = 0.25 * np.sin(np.linspace(0, 400 * np.pi, 44100))
        self.assertAlmostEqual(peak(louder(wav_of(quiet))), 0.89, delta=0.02)

    def test_loud_audio_is_not_made_louder_or_clipped(self):
        loud = 0.95 * np.sin(np.linspace(0, 400 * np.pi, 44100))
        self.assertAlmostEqual(peak(louder(wav_of(loud))), 0.95, delta=0.01)

    def test_near_silence_is_not_blown_up_into_noise(self):
        hiss = 0.01 * np.sin(np.linspace(0, 400 * np.pi, 44100))
        self.assertLessEqual(peak(louder(wav_of(hiss))), 0.05)  # at most 4x

    def test_anything_that_is_not_a_16_bit_wav_is_passed_through_unchanged(self):
        self.assertEqual(louder(b'{"error": "x"}'), b'{"error": "x"}')
        self.assertEqual(louder(b"RIFF....WAVEjunk"), b"RIFF....WAVEjunk")

    def test_the_sample_rate_and_length_are_kept(self):
        quiet = 0.2 * np.sin(np.linspace(0, 400 * np.pi, 22050))
        before = wav_of(quiet, rate=22050)
        with wave.open(io.BytesIO(louder(before))) as w:
            self.assertEqual((w.getframerate(), w.getnframes(), w.getnchannels()), (22050, 22050, 1))


if __name__ == "__main__":
    unittest.main()
