"""Evidence choice for /api/v1/ask, with a fake camera memory (no network, no database, no waiting).

Run from services/ai-backend:  .venv\\Scripts\\python -m unittest discover tests
"""

import unittest
from unittest.mock import patch
from datetime import UTC, datetime, timedelta

from app import assistant

ASKED = datetime(2026, 11, 8, 15, 0, 0, tzinfo=UTC)


def frame(seconds: float, name: str) -> dict:
    stamp = (ASKED + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z")
    return {"frame_id": name, "captured_at": stamp}


class FakeMemory:
    def __init__(self, frames):
        self.frames, self.calls = frames, []

    def search(self, session_id, query, mode, limit):
        self.calls.append((mode, limit))
        return list(self.frames)[:limit]


class EvidenceTests(unittest.TestCase):
    def test_in_front_waits_then_takes_only_the_newest_view_after_question(self):
        memory = FakeMemory([frame(3, "after-3s"), frame(1, "after-1s"), frame(-1, "before-1s"), frame(-6, "before-6s")])
        waited = []
        mode, frames = assistant.find_evidence(memory, "s", "what's in front of me", ASKED, 3, waited.append)
        self.assertEqual(waited, [3])
        self.assertEqual(mode, "latest")
        self.assertEqual([f["frame_id"] for f in frames], ["after-3s"])
        self.assertEqual(memory.calls, [("latest", assistant.LATEST_POOL)])

    def test_only_frames_from_well_before_cannot_answer_the_current_question(self):
        memory = FakeMemory([frame(-3, "before-3s"), frame(-4, "before-4s"), frame(-8, "before-8s")])
        _, frames = assistant.find_evidence(memory, "s", "what is this", ASKED, 0)
        self.assertEqual([f["frame_id"] for f in frames], [])

    def test_the_view_from_while_the_user_was_speaking_answers_at_once(self):
        memory, waited = FakeMemory([frame(-1, "while-speaking"), frame(-6, "previous-question")]), []
        _, frames = assistant.find_evidence(memory, "s", "what is this", ASKED, 0, waited.append, 8)
        self.assertEqual([f["frame_id"] for f in frames], ["while-speaking"])
        self.assertEqual(waited, [])  # no waiting at all

    def test_only_the_newest_post_question_frame_is_used(self):
        memory = FakeMemory([frame(2, "after-2s"), frame(1, "after-1s")])
        _, frames = assistant.find_evidence(memory, "s", "read the sign", ASKED, 0)
        self.assertEqual([f["frame_id"] for f in frames], ["after-2s"])

    def test_questions_about_the_past_never_wait(self):
        memory = FakeMemory([frame(-30, "passed")])
        waited = []
        mode, _ = assistant.find_evidence(memory, "s", "what did I just pass", ASKED, 3, waited.append)
        self.assertEqual((mode, waited), ("recent", []))

    def test_next_question_waits_for_a_changed_view_instead_of_reusing_previous_answer_evidence(self):
        class Arriving(FakeMemory):
            def search(self, session_id, query, mode, limit):
                self.calls.append((mode, limit))
                return [frame(2, "new-place"), frame(-3, "old-place")] if len(self.calls) >= 3 else [frame(-3, "old-place")]
        memory, now = Arriving([]), [0.0]
        sleep = lambda seconds: now.__setitem__(0, now[0] + seconds)
        mode, frames = assistant.find_evidence(memory, "s", "what is in front of me", ASKED, 0, sleep, 8, lambda: now[0])
        self.assertEqual([item["frame_id"] for item in frames], ["new-place"])
        self.assertEqual(now[0], 1.0)  # third check, half a second apart
        self.assertTrue(all(mode == "latest" for mode, _ in memory.calls))

    def test_stalled_third_question_does_not_fall_back_to_two_minute_memory(self):
        memory, now = FakeMemory([frame(-60, "old-place")]), [0.0]
        sleep = lambda seconds: now.__setitem__(0, now[0] + seconds)
        mode, frames = assistant.find_evidence(memory, "s", "describe this", ASKED, 0, sleep, 3, lambda: now[0])
        self.assertEqual((mode, frames), ("latest", []))
        self.assertEqual(now[0], 3)
        self.assertTrue(all(mode == "latest" for mode, _ in memory.calls))

    def test_keeps_checking_while_a_new_session_has_no_frames_yet(self):
        class Arriving(FakeMemory):
            def search(self, session_id, query, mode, limit):
                self.calls.append((mode, limit))
                return [frame(5, "first")] if len(self.calls) >= 3 else []

        memory, now = Arriving([]), [0.0]
        sleep = lambda seconds: now.__setitem__(0, now[0] + seconds)
        _, frames = assistant.find_evidence(memory, "s", "what's in front of me", ASKED, 0, sleep, 8, lambda: now[0])
        self.assertEqual([f["frame_id"] for f in frames], ["first"])
        self.assertEqual(now[0], 1.0)  # found on the third check, half a second apart

    def test_gives_up_after_the_startup_wait(self):
        memory, now = FakeMemory([]), [0.0]
        sleep = lambda seconds: now.__setitem__(0, now[0] + seconds)
        mode, frames = assistant.find_evidence(memory, "s", "what's in front of me", ASKED, 0, sleep, 8, lambda: now[0])
        self.assertEqual((mode, frames), ("latest", []))
        self.assertEqual(now[0], 8.0)

    @patch.object(assistant.vision_provider, "configured", lambda: False)
    def test_answer_uses_the_configured_wait(self):
        memory = FakeMemory([frame(1, "after"), frame(-1, "before")])
        result = assistant.answer("what's in front of me", "en", "s", memory, asked_at=ASKED, wait=0)
        self.assertEqual(result.evidence_frame_ids, ["after"])
        self.assertTrue(result.uncertain)
        self.assertEqual(assistant.AFTER_SECONDS, 0.0)  # no fixed wait any more


if __name__ == "__main__":
    unittest.main()
