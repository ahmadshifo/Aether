"""Live narration: one new, short, never-"safe" line when the view changes; quiet otherwise (no network, no database).

Run from services/ai-backend:  .venv\\Scripts\\python -m unittest discover tests
"""

import io
import json
import os
import unittest
from datetime import UTC, datetime, timedelta
from unittest import mock

from fastapi.testclient import TestClient
from PIL import Image

from app import narration, obstacle
from app.auth import signed_in_user_id
from app.main import app
from app.memory_client import MemoryUnavailable
from app.vision_provider import VisionUnavailable

SESSION = "6b7cf399-ca35-4570-a4b6-831f3a973611"


def jpeg(shade):
    buffer = io.BytesIO()
    Image.new("RGB", (64, 48), (shade, shade, shade)).save(buffer, "JPEG")
    return buffer.getvalue()


class FakeMemory:
    """The newest live frame, its picture, and what was asked for."""

    def __init__(self, shade=100, age=1.0):
        self.shade, self.age, self.searches = shade, age, []

    def search(self, session_id, query, mode, limit):
        self.searches.append(mode)
        taken = (datetime.now(UTC) - timedelta(seconds=self.age)).isoformat().replace("+00:00", "Z")
        return [{"frame_id": "f1", "captured_at": taken}]

    def image(self, frame_id):
        return jpeg(self.shade)


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def gemini(say, kind="hazard"):
    return {"candidates": [{"content": {"parts": [{"text": json.dumps({"say": say, "kind": kind})}]}}]}


class Narration(unittest.TestCase):
    def setUp(self):
        narration._sessions.clear()
        obstacle._last_call.clear()
        self.clock = Clock()
        env = mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test-key", "AI_PROVIDER": "gemini"})
        env.start()
        self.addCleanup(env.stop)
        self.replies, self.sent = [], []

        def race(model, key, body, timeout):
            self.sent.append(body)
            return self.replies.pop(0)

        patcher = mock.patch("app.vision_provider._race", side_effect=race)
        patcher.start()
        self.addCleanup(patcher.stop)

    def step(self, memory, language="en"):
        return narration.run(SESSION, "user-a", language, memory, clock=self.clock)

    def test_a_new_view_is_described_once_and_a_still_view_stays_quiet(self):
        memory = FakeMemory()
        self.replies = [gemini("Stairs going down ahead")]
        self.assertEqual(self.step(memory), {"say": "Stairs going down ahead.", "reason": "said"})
        self.assertEqual(memory.searches, ["latest"])  # latest frames: no search-by-meaning call
        self.clock.now += 6
        self.assertEqual(self.step(memory)["reason"], "same_scene")
        self.assertEqual(len(self.sent), 1)

    def test_a_small_change_like_a_moving_hand_is_dropped_without_an_ai_look(self):
        self.replies = [gemini("A desk ahead")]
        self.step(FakeMemory(shade=100))
        self.clock.now += 3
        self.assertEqual(self.step(FakeMemory(shade=115))["reason"], "same_scene")   # 15 apart: same view
        self.assertEqual(len(self.sent), 1)

    def test_no_second_look_within_two_seconds_or_right_after_an_obstacle_warning(self):
        self.replies = [gemini("A door on your left"), gemini("A table ahead")]
        self.step(FakeMemory())
        self.clock.now += 1
        self.assertEqual(self.step(FakeMemory(shade=200))["reason"], "too_soon")
        # The changed view was not marked as seen: one second later it is looked at.
        self.clock.now += 1
        self.assertEqual(self.step(FakeMemory(shade=200))["reason"], "said")
        self.clock.now += 10
        obstacle._last_call["user-a"] = self.clock.now - 1
        self.assertEqual(self.step(FakeMemory(shade=10))["reason"], "too_soon")
        self.assertEqual(len(self.sent), 2)

    def test_a_changed_view_is_looked_at_and_gemini_hears_what_was_already_said(self):
        self.replies = [gemini("A door on your left"), gemini("A sign ahead says EXIT", "text")]
        self.step(FakeMemory(shade=40))
        self.clock.now += 6
        result = self.step(FakeMemory(shade=200))
        self.assertEqual(result["say"], "A sign ahead says EXIT.")
        self.assertIn("A door on your left.", self.sent[1]["contents"][0]["parts"][0]["text"])

    def test_a_repeat_or_nothing_new_is_not_said(self):
        self.replies = [gemini("An open door on your left"), gemini("Open door on your left"), gemini("", "none")]
        self.step(FakeMemory(shade=40))
        self.clock.now += 6
        self.assertEqual(self.step(FakeMemory(shade=200))["reason"], "nothing_new")
        self.clock.now += 6
        self.assertEqual(self.step(FakeMemory(shade=40))["reason"], "nothing_new")

    def test_never_says_a_way_is_safe(self):
        self.replies = [gemini("The path ahead is safe")]
        self.assertEqual(self.step(FakeMemory())["reason"], "nothing_new")

    def test_an_old_frame_is_not_narrated(self):
        self.assertEqual(self.step(FakeMemory(age=30))["reason"], "no_frame")
        self.assertEqual(self.sent, [])

    def test_memory_down_quota_and_no_key_are_reported(self):
        memory = FakeMemory()
        memory.search = mock.Mock(side_effect=MemoryUnavailable("down"))
        self.assertEqual(self.step(memory)["reason"], "offline")
        self.clock.now += 6
        with mock.patch.object(narration, "look", side_effect=VisionUnavailable("quota")):
            self.assertEqual(self.step(FakeMemory(shade=150))["reason"], "quota")
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": ""}):
            self.assertEqual(self.step(FakeMemory())["reason"], "no_ai")

    def test_the_request_asks_in_the_users_language_with_the_picture(self):
        self.replies = [gemini("درج نازل أمامك")]
        self.assertEqual(self.step(FakeMemory(), "ar")["say"], "درج نازل أمامك.")
        body = self.sent[0]
        self.assertIn("Arabic", body["systemInstruction"]["parts"][0]["text"])
        self.assertEqual(body["contents"][0]["parts"][1]["inline_data"]["mime_type"], "image/jpeg")


class NarrationRoutes(unittest.TestCase):
    def setUp(self):
        app.dependency_overrides[signed_in_user_id] = lambda: "user-a"
        self.addCleanup(app.dependency_overrides.clear)
        owner = mock.patch.object(narration, "_check_session_owner")
        self.owner = owner.start()
        self.addCleanup(owner.stop)
        self.client = TestClient(app)

    def test_post_checks_the_owner_and_returns_one_step(self):
        with mock.patch.object(narration, "run", return_value={"say": None, "reason": "same_scene"}) as step:
            reply = self.client.post("/api/v1/narration", json={"session_id": SESSION, "language": "fr"})
        self.assertEqual(reply.status_code, 200)
        self.assertEqual(reply.json(), {"say": None, "reason": "same_scene"})
        self.owner.assert_called_once_with(SESSION, "user-a")
        self.assertEqual(step.call_args.args[:3], (SESSION, "user-a", "fr"))

    def test_bad_language_is_refused_and_stop_forgets_the_session(self):
        self.assertEqual(self.client.post("/api/v1/narration", json={"session_id": SESSION, "language": "de"}).status_code, 422)
        narration._sessions[SESSION] = {"said": []}
        self.assertEqual(self.client.delete(f"/api/v1/narration/{SESSION}").status_code, 204)
        self.assertNotIn(SESSION, narration._sessions)


if __name__ == "__main__":
    unittest.main()
