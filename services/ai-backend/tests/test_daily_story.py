"""The AI-written daily summary: written from today's own log, reused until something new happens (no network, no DB).

Run from services/ai-backend:  .venv\\Scripts\\python -m unittest discover tests
"""

import json
import os
import unittest
from datetime import datetime
from unittest import mock

from fastapi.testclient import TestClient

from app import daily_story
from app.auth import signed_in_user_id
from app.main import app
from app.vision_provider import VisionUnavailable

NOW = datetime(2026, 12, 1, 15, 0)          # naive UTC, like the database
OFFSET = -120                               # Lebanon in winter: 17:00 local


def rows(questions=1, sos=0):
    question_rows = [{"asked_at": datetime(2026, 12, 1, 8 + i, 5), "question": "What does the sign say?",
                      "answer": "It says EXIT.", "language": "en", "uncertain": i == 1, "location_label": "Hamra"}
                     for i in range(questions)]
    sessions = [{"session_id": "s1", "started_at": datetime(2026, 12, 1, 8), "ended_at": datetime(2026, 12, 1, 9)}]
    alerts = [{"acknowledged_at": None} for _ in range(sos)]
    return lambda user, start, end: (question_rows, (sessions, alerts))


class FakeMemory:
    def __init__(self, frames=None):
        self.frames = frames if frames is not None else [
            {"frame_id": "f1", "captured_at": "2026-12-01T08:30:00Z", "caption": "A kitchen counter with keys.",
             "objects": ["keys", "mug"], "ocr_text": ""},
            {"frame_id": "f2", "captured_at": "2026-11-30T08:30:00Z", "caption": "Yesterday's frame.", "objects": [], "ocr_text": ""}]

    def timeline(self, session_id, limit):
        return self.frames


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


def gemini(text):
    return {"candidates": [{"content": {"parts": [{"text": json.dumps({"summary": text})}]}}]}


class DailyStory(unittest.TestCase):
    def setUp(self):
        daily_story._cache.clear()
        self.clock = Clock()
        env = mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"})
        env.start()
        self.addCleanup(env.stop)
        self.sent, self.replies = [], []

        def race(model, key, body, timeout):
            self.sent.append(body)
            return self.replies.pop(0)

        patcher = mock.patch("app.vision_provider._race", side_effect=race)
        patcher.start()
        self.addCleanup(patcher.stop)

    def story(self, read=None, memory=None, language="en"):
        return daily_story.story("user-a", OFFSET, language, memory or FakeMemory(), now=NOW, clock=self.clock,
                                 read=read or rows())

    def test_the_paragraph_is_written_from_todays_log_only(self):
        self.replies = [gemini("This morning they read an EXIT sign in Hamra and saw keys on a kitchen counter.")]
        result = self.story(read=rows(questions=2, sos=1))
        self.assertEqual(result["status"], "written")
        self.assertIn("EXIT", result["story"])
        log_text = self.sent[0]["contents"][0]["parts"][0]["text"]
        self.assertIn("Q 10:05 (morning) in Hamra", log_text)           # local time (UTC+2)
        self.assertIn("answered (unsure)", log_text)
        self.assertIn("F 10:30 (morning): saw A kitchen counter with keys.", log_text)
        self.assertNotIn("Yesterday", log_text)                # yesterday's frame is left out
        self.assertIn("1 SOS alerts (1 not answered", log_text)
        rules = self.sent[0]["systemInstruction"]["parts"][0]["text"]
        self.assertIn("Never say anything\nwas safe", rules)
        self.assertIn("Never say who a person is", rules)

    def test_an_unchanged_day_is_not_written_again(self):
        self.replies = [gemini("First paragraph.")]
        self.story()
        self.clock.now += 3600
        self.assertEqual(self.story()["status"], "cached")
        self.assertEqual(len(self.sent), 1)

    def test_a_changed_day_waits_five_minutes_before_rewriting(self):
        self.replies = [gemini("First."), gemini("Second.")]
        self.story()
        self.clock.now += 60
        self.assertEqual(self.story(read=rows(questions=3))["story"], "First.")
        self.clock.now += 300
        self.assertEqual(self.story(read=rows(questions=3))["story"], "Second.")

    def test_an_empty_day_needs_no_ai(self):
        result = self.story(read=rows(questions=0), memory=FakeMemory([]), language="ar")
        self.assertEqual(result, {"story": daily_story.EMPTY["ar"], "status": "empty", "written_at": None})
        self.assertEqual(self.sent, [])

    def test_quota_keeps_the_older_paragraph_or_says_why(self):
        with mock.patch("app.vision_provider.generate", side_effect=VisionUnavailable("quota")):
            self.assertEqual(self.story()["status"], "quota")
        self.replies = [gemini("Older.")]
        self.story()
        self.clock.now += 400
        with mock.patch("app.vision_provider.generate", side_effect=VisionUnavailable("quota")):
            self.assertEqual(self.story(read=rows(questions=4))["story"], "Older.")

    def test_without_a_key_it_says_so(self):
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": ""}):
            self.assertEqual(self.story()["status"], "no_ai")

    def test_language_is_asked_for(self):
        self.replies = [gemini("Ce matin...")]
        self.story(language="fr")
        self.assertIn("French", self.sent[0]["systemInstruction"]["parts"][0]["text"])

    def test_route_passes_the_time_zone_and_language(self):
        app.dependency_overrides[signed_in_user_id] = lambda: "user-a"
        self.addCleanup(app.dependency_overrides.clear)
        with mock.patch.object(daily_story, "story", return_value={"story": "x", "status": "cached", "written_at": None}) as call:
            reply = TestClient(app).get("/api/v1/summary/story?tz_offset=-120&language=ar")
        self.assertEqual(reply.status_code, 200)
        self.assertEqual(call.call_args.args[:3], ("user-a", -120, "ar"))
        self.assertEqual(TestClient(app).get("/api/v1/summary/story?language=de").status_code, 422)


if __name__ == "__main__":
    unittest.main()
