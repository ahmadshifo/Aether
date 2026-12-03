"""Only the account's own phone and dashboard may send or watch its live video (no database, no network).

Run from services/ai-backend:  .venv\\Scripts\\python -m unittest discover tests
"""

import unittest
from unittest import mock

from fastapi.testclient import TestClient

from app import media
from app.auth import signed_in_user_id
from app.main import app

SESSION = "6b7cf399-ca35-4570-a4b6-831f3a973611"
OTHER = "0d1c2b3a-0000-4000-8000-000000000001"


def check(**fields):
    return media.media_allowed(media.MediaCheck(**fields))


class Tokens(unittest.TestCase):
    def test_token_opens_only_its_own_session_and_action(self):
        token = media.make_token(SESSION, "read")
        self.assertTrue(check(action="read", path=f"live/{SESSION}", protocol="webrtc", ip="192.168.1.5", token=token))
        self.assertFalse(check(action="read", path=f"live/{OTHER}", protocol="webrtc", ip="192.168.1.5", token=token))
        self.assertFalse(check(action="publish", path=f"live/{SESSION}", protocol="webrtc", ip="192.168.1.5", token=token))

    def test_no_token_wrong_token_or_old_token_is_refused(self):
        self.assertFalse(check(action="read", path=f"live/{SESSION}", protocol="webrtc", ip="127.0.0.1"))
        self.assertFalse(check(action="read", path=f"live/{SESSION}", protocol="webrtc", ip="::1", token="abc.def"))
        old = media.make_token(SESSION, "read", now=1000)
        self.assertFalse(media.token_allows(old, SESSION, "read", now=1000 + media.TOKEN_SECONDS + 1))
        forged = media.make_token(SESSION, "read").split(".")[0] + "." + media._b64(b"x" * 32)
        self.assertFalse(check(action="read", path=f"live/{SESSION}", protocol="webrtc", ip="::1", token=forged))

    def test_multimedia_reads_rtsp_from_this_pc_only(self):
        self.assertTrue(check(action="read", path=f"live/{SESSION}", protocol="rtsp", ip="127.0.0.1"))
        self.assertFalse(check(action="read", path=f"live/{SESSION}", protocol="rtsp", ip="192.168.1.5"))
        self.assertFalse(check(action="publish", path=f"live/{SESSION}", protocol="rtsp", ip="127.0.0.1"))

    def test_stream_list_api_only_from_this_pc(self):
        self.assertTrue(check(action="api", path="", protocol="", ip="127.0.0.1"))
        self.assertFalse(check(action="api", path="", protocol="", ip="192.168.1.5"))


class Routes(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)
        app.dependency_overrides[signed_in_user_id] = lambda: "user-a"

    def tearDown(self):
        app.dependency_overrides.clear()

    def owner(self, user_id):
        cursor = mock.MagicMock()
        cursor.fetchone.return_value = {"user_id": user_id} if user_id else None
        conn = mock.MagicMock()
        conn.cursor.return_value.__enter__.return_value = cursor
        return mock.patch.object(media, "_connect", return_value=conn)

    def post_token(self, action):
        return self.client.post("/api/v1/media/token", json={"session_id": SESSION, "action": action})

    def test_dashboard_gets_a_watch_key_only_for_its_own_session(self):
        with self.owner("user-a"):
            ok = self.post_token("read")
        self.assertEqual(ok.status_code, 200)
        self.assertTrue(media.token_allows(ok.json()["token"], SESSION, "read"))
        with self.owner("user-b"):
            self.assertEqual(self.post_token("read").status_code, 403)
        with self.owner(None):
            self.assertEqual(self.post_token("read").status_code, 403)

    def test_phone_may_publish_a_new_session_but_not_someone_elses(self):
        with self.owner(None):
            self.assertEqual(self.post_token("publish").status_code, 200)
        with self.owner("user-b"):
            self.assertEqual(self.post_token("publish").status_code, 403)

    def test_mediamtx_check_answers_200_or_401(self):
        token = media.make_token(SESSION, "read")
        good = {"action": "read", "path": f"live/{SESSION}", "protocol": "webrtc", "ip": "192.168.1.5", "token": token}
        mediamtx = TestClient(app, client=("127.0.0.1", 50000))  # MediaMTX runs on this PC
        self.assertEqual(mediamtx.post("/api/v1/media/auth", json=good).status_code, 200)
        self.assertEqual(mediamtx.post("/api/v1/media/auth", json={**good, "token": ""}).status_code, 401)
        # The check itself is reachable only from this PC, not from a phone on the Wi-Fi.
        outside = TestClient(app, client=("192.168.1.5", 50000))
        self.assertEqual(outside.post("/api/v1/media/auth", json=good).status_code, 403)


if __name__ == "__main__":
    unittest.main()
