"""Member 2: define public answer, question-history, status and basic health endpoints.

POST /api/v1/ask (shared contract AskRequest -> AskResponse):
1. checks the camera session belongs to the signed-in account,
2. answers with Gemini (assistant.py): about the camera's frames, or, for a question about the past,
   from the user's last 24 hours of questions and saved frames (history_answer.py),
3. saves question + answer + evidence to the history,
4. asks the multimedia service to keep this session's evidence frames (so they survive the 2-minute memory).
Asking again with the same question_id returns the saved answer instead of answering twice.
"""

import logging
import uuid
from contextlib import closing
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, Request
from pydantic import BaseModel, ConfigDict, Field

from app import assistant
from app.auth import ApiError, _connect, signed_in_user_id
from app.depth import DepthSnapshot
from app.history import get_question, record_question
from app.history_location import HistoryLocation
from app.memory_client import MemoryClient, MemoryUnavailable

router = APIRouter(prefix="/api/v1", tags=["ask"])
log = logging.getLogger("ai.ask")


# ---------- shapes ----------

# Body of POST /ask from the phone (question, language, optional depth and place).
class AskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: uuid.UUID
    question_id: uuid.UUID
    question: str = Field(min_length=1, max_length=2000)
    language: Literal["en", "ar", "fr"]
    location: HistoryLocation | None = None
    depth: DepthSnapshot | None = None


# What /ask sends back to the phone.
class AskResponse(BaseModel):
    question_id: uuid.UUID
    answer: str
    language: Literal["en", "ar", "fr"]
    uncertain: bool
    evidence_frame_ids: list[uuid.UUID]
    location: HistoryLocation | None = None


# ---------- helpers ----------

# A MemoryClient carrying this request's login cookie. Used by ask().
def memory_client(request: Request) -> MemoryClient:
    return MemoryClient(request.headers.get("cookie"))


# 403 if the session belongs to another account. Used by ask() and obstacle.py.
def _check_session_owner(session_id: str, user_id: str) -> None:
    with closing(_connect()) as conn, conn.cursor() as cur:
        cur.execute("SELECT user_id FROM sessions WHERE session_id = %s", (session_id,))
        row = cur.fetchone()
    if row and row["user_id"] not in (None, user_id):
        raise ApiError(403, "session_not_yours", "This camera session belongs to another account.")


# Saves the frames an answer used (multimedia POST /frames/keep). Run by ask() after the reply is sent.
def _keep_evidence(memory: MemoryClient, session_id: str, question_id: str, frame_ids: list[str]) -> None:
    try:
        kept = memory.keep(session_id, frame_ids)
        if kept.get("missing"):
            log.warning("Question %s: %d evidence frame(s) were already gone", question_id, len(kept["missing"]))
    except MemoryUnavailable as error:
        log.warning("Question %s: evidence frames not kept (%s)", question_id, error)


# ---------- route ----------

# POST /api/v1/ask: the phone's spoken question. Answers, saves it to history, keeps its frames.
@router.post("/ask", response_model=AskResponse)
def ask(body: AskRequest, user_id: str = Depends(signed_in_user_id),
        memory: MemoryClient = Depends(memory_client), request: Request = None,
        background: BackgroundTasks = None) -> AskResponse:
    arrived = request.state.ask_arrival if request else datetime.now(UTC)
    session_id, question_id = str(body.session_id), str(body.question_id)
    question = body.question.strip()
    if not question:
        raise ApiError(400, "empty_question", "The question is empty.")
    saved = get_question(user_id, question_id)
    if saved:
        return AskResponse(question_id=question_id, answer=saved["answer"], language=saved["language"],
                           uncertain=saved["uncertain"], evidence_frame_ids=saved["evidence_frame_ids"], location=saved.get("location"))
    _check_session_owner(session_id, user_id)

    # The question's time is when it arrived; "what's in front of me" then waits a few seconds for newer frames.
    asked_at = arrived.replace(tzinfo=None)
    result = assistant.answer(question, body.language, session_id, memory, asked_at=arrived, user_id=user_id,
                              depth=body.depth)
    record_question(user_id, session_id, question_id, question, result.text, body.language,
                    result.uncertain, result.evidence_frame_ids, asked_at=asked_at, location=body.location)
    # A concurrent retry may have won INSERT IGNORE. Return what MySQL actually kept,
    # including that request's original area, rather than claiming a different tag was saved.
    persisted = get_question(user_id, question_id)
    if persisted is None:
        raise ApiError(503, "history_save_failed", "The answer could not be saved. Please try again.")
    # History answers point at frames that were already saved (maybe in an earlier session): nothing to keep.
    # Keeping runs after the reply is sent: the memory reads, captions and indexes each kept frame, which took
    # seconds and made the phone wait for work the answer does not need.
    if result.evidence_frame_ids and result.mode != "history":
        if background is not None:
            background.add_task(_keep_evidence, memory, session_id, question_id, result.evidence_frame_ids)
        else:
            _keep_evidence(memory, session_id, question_id, result.evidence_frame_ids)
    return AskResponse(question_id=question_id, answer=persisted["answer"], language=persisted["language"],
                       uncertain=persisted["uncertain"], evidence_frame_ids=persisted["evidence_frame_ids"], location=persisted.get("location"))
