"""The obstacle warning names what is close and where, with the measured distance (no network, no database).

Run from services/ai-backend:  .venv\\Scripts\\python -m unittest discover tests
"""

import base64
import io
import json
import time
import unittest
from unittest import mock

from fastapi.testclient import TestClient
from PIL import Image

from app import obstacle, vision_provider
from app.auth import signed_in_user_id
from app.main import app

SESSION = "6b7cf399-ca35-4570-a4b6-831f3a973611"


def body(language="en", near_m=0.8):
    buffer = io.BytesIO()
    Image.new("RGB", (64, 48), (120, 90, 60)).save(buffer, "JPEG")
    return {"session_id": SESSION, "language": language, "near_m": near_m,
            "depth": {"timestampMs": time.time() * 1000, "centerM": near_m,
                      "jpeg": base64.b64encode(buffer.getvalue()).decode()}}


def gemini(name, side="ahead"):
    return {"candidates": [{"content": {"parts": [{"text": json.dumps({"name": name, "side": side})}]}}]}


class Obstacle(unittest.TestCase):
    def setUp(self):
        app.dependency_overrides[signed_in_user_id] = lambda: "user-a"
        obstacle._last_call.clear()
        self.client = TestClient(app)
        patches = [mock.patch.object(obstacle, "_check_session_owner"),
                   mock.patch.object(obstacle, "_private_jpeg", return_value=b"jpeg"),
                   mock.patch.object(vision_provider, "configured", return_value=True),
                   mock.patch.dict("os.environ", {"GEMINI_API_KEY": "test"})]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self):
        app.dependency_overrides.clear()

    def post(self, reply, **kwargs):
        with mock.patch.object(vision_provider, "_post", return_value=reply):
            return self.client.post("/api/v1/obstacle", json=body(**kwargs)).json()

    def test_names_the_thing_its_side_and_distance(self):
        result = self.post(gemini("a closed door"))
        self.assertEqual(result, {"warning": "Careful: a closed door straight ahead, about 80 centimeters away.", "named": True})

    def test_side_and_language(self):
        self.assertEqual(self.post(gemini("a chair in the way", "left"), near_m=1.5)["warning"],
                         "Careful: a chair in the way ahead on your left, about 1.5 meters away.")
        obstacle._last_call.clear()
        self.assertEqual(self.post(gemini("une porte fermée", "right"), language="fr")["warning"],
                         "Attention : une porte fermée, devant, sur votre droite, à environ 80 centimètres.")

    def test_unsure_or_safe_answers_fall_back_to_distance_only(self):
        self.assertEqual(self.post(gemini(""))["warning"], "Careful: something ahead, about 80 centimeters away.")
        obstacle._last_call.clear()
        self.assertFalse(self.post(gemini("a safe path"))["named"])

    def test_at_most_one_ai_call_every_few_seconds(self):
        with mock.patch.object(vision_provider, "_post", return_value=gemini("a wall")) as post:
            first = self.client.post("/api/v1/obstacle", json=body()).json()
            second = self.client.post("/api/v1/obstacle", json=body()).json()
        self.assertTrue(first["named"])
        self.assertFalse(second["named"])
        self.assertEqual(post.call_count, 1)


if __name__ == "__main__":
    unittest.main()
