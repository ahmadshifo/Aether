"""Member 2: the AI-written daily summary on the dashboard's Overview card ("Today, in words").

GET /api/v1/summary/story?tz_offset=-120&language=en returns a short paragraph a caregiver can read at a glance,
written by Gemini (text only, no pictures) from today's own records:
- the questions asked today and the answers given (questions table, with the area when it was saved),
- what the camera saved today: each saved frame's caption, objects and read text (multimedia timeline),
- the day's counts: camera time, unsure answers, SOS alerts (summary.build_summary).

Gemini must use only that log, never guess who a person is, and never call anything safe. The paragraph is
kept in memory and written again only when something new happened (and at most every REWRITE_SECONDS), so
reloading the dashboard does not use up the daily Gemini quota.
"""

import logging
import threading
import time
from contextlib import closing
from datetime import datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request

from app import vision_provider
from app.auth import _connect, _iso, _now, signed_in_user_id
from app.history_answer import _short
from app.memory_client import MemoryClient, MemoryUnavailable
from app.summary import build_summary, day_window
from app.vision_provider import VisionUnavailable

log = logging.getLogger("ai.daily_story")
router = APIRouter(prefix="/api/v1", tags=["summary"])

REWRITE_SECONDS = 300      # an unchanged day is never rewritten; a changed one at most every 5 minutes
MAX_QUESTIONS = 40
MAX_FRAMES = 60

LANGUAGE_NAMES = {"en": "English", "ar": "Arabic (simple Modern Standard Arabic)", "fr": "French"}

EMPTY = {"en": "Nothing has happened yet today.",
         "ar": "لم يحدث شيء بعد اليوم.",
         "fr": "Rien ne s'est encore passé aujourd'hui."}

INSTRUCTIONS = """You write the daily summary a caregiver reads about a blind or low-vision person who uses
Aether, a camera assistant. You get today's log: the day's numbers, the questions they asked with the answers
they got (Q lines), and what the camera saved (F lines). Times are the caregiver's local time.

Write in {language}, 3 to 5 short sentences, at most 90 words, plain text (no lists, no markdown):
- what they mostly used Aether for and roughly when (morning, afternoon, evening),
- the places and things that came up (for example a kitchen, a sign that said EXIT, keys on a table),
- anything the caregiver should notice: SOS alerts, several unsure answers, or questions about obstacles.
Rules: use only the log; never invent places, objects or text. Never say who a person is. Never say anything
was safe. Do not repeat the raw numbers as a list. If the log is thin, say so in one short sentence."""

SCHEMA = {"type": "OBJECT", "properties": {"summary": {"type": "STRING"}}, "required": ["summary"]}

_lock = threading.Lock()
_cache: dict[tuple, dict] = {}   # (user_id, day_start, language) -> {"signature", "written", "story"}


# ---------- reading today's records ----------

# Today's questions and answers, oldest first. Used by story().
def todays_questions(user_id: str, start: datetime, end: datetime) -> list[dict]:
    with closing(_connect()) as conn, conn.cursor() as cur:
        cur.execute("SELECT asked_at, question, answer, language, uncertain, location_label FROM questions "
                    "WHERE user_id = %s AND asked_at >= %s AND asked_at < %s ORDER BY asked_at LIMIT %s",
                    (user_id, start, end, MAX_QUESTIONS))
        return list(cur.fetchall())


# Today's camera sessions and SOS alerts. Used by story().
def todays_sessions_and_sos(user_id: str, start: datetime, end: datetime) -> tuple[list[dict], list[dict]]:
    with closing(_connect()) as conn, conn.cursor() as cur:
        cur.execute("SELECT session_id, started_at, ended_at FROM sessions WHERE user_id = %s AND started_at < %s "
                    "AND (ended_at IS NULL OR ended_at >= %s)", (user_id, end, start))
        sessions = list(cur.fetchall())
        cur.execute("SELECT acknowledged_at FROM sos_alerts WHERE user_id = %s AND created_at >= %s AND created_at < %s",
                    (user_id, start, end))
        return sessions, list(cur.fetchall())


# What the camera saved today that says something (caption, objects or text), oldest first. Used by story().
def todays_frames(memory: MemoryClient, sessions: list[dict], start: datetime, end: datetime) -> list[dict]:
    frames = []
    for session in sessions[-6:]:
        try:
            frames += memory.timeline(session["session_id"], 100)
        except MemoryUnavailable as error:
            log.warning("Saved frames unavailable for the daily summary: %s", error)
            break
    useful = []
    for frame in frames:
        taken = _naive(frame.get("captured_at"))
        said = (frame.get("caption") or "").strip() or frame.get("objects") or (frame.get("ocr_text") or "").strip()
        if taken and start <= taken < end and said:
            useful.append({**frame, "_taken": taken})
    useful.sort(key=lambda frame: frame["_taken"])
    return useful[-MAX_FRAMES:]


# An ISO time as naive UTC (like the database), or None. Used by todays_frames.
def _naive(value) -> datetime | None:
    try:
        moment = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return moment.replace(tzinfo=None) - (moment.utcoffset() or timedelta())


# ---------- the log Gemini reads ----------

# "14:05 (afternoon)" in the caregiver's time zone, so the AI never has to guess the part of the day. Used by build_log.
def _clock(moment: datetime, tz_offset: int) -> str:
    local = moment - timedelta(minutes=tz_offset)
    part = "night" if local.hour < 5 else "morning" if local.hour < 12 else "afternoon" if local.hour < 18 else "evening"
    return f"{local:%H:%M} ({part})"


# The text log for Gemini. Used by story(); tested in tests/test_daily_story.py.
def build_log(day: dict, questions: list[dict], frames: list[dict], tz_offset: int) -> str:
    lines = [f"Numbers: {day['questions']} questions, {day['unsure_answers']} unsure answers, "
             f"camera on for {day['camera_minutes']} minutes in {day['sessions']} sessions, "
             f"{day['sos_alerts']} SOS alerts ({day['sos_unanswered']} not answered by a caregiver)."]
    for row in questions:
        place = f" in {_short(row['location_label'], 80)}" if row.get("location_label") else ""
        unsure = " (unsure)" if row.get("uncertain") else ""
        lines.append(f"Q {_clock(row['asked_at'], tz_offset)}{place}: asked \"{_short(row['question'], 160)}\"; "
                     f"answered{unsure} \"{_short(row['answer'], 200)}\"")
    for frame in frames:
        parts = [f"F {_clock(frame['_taken'], tz_offset)}:"]
        if (frame.get("caption") or "").strip():
            parts.append(f"saw {_short(frame['caption'], 160).rstrip('.')}.")
        if frame.get("objects"):
            parts.append("Objects: " + ", ".join(_short(label, 40) for label in frame["objects"][:8]) + ".")
        if (frame.get("ocr_text") or "").strip():
            parts.append(f"Text read: \"{_short(frame['ocr_text'], 120)}\".")
        lines.append(" ".join(parts))
    return "\n".join(lines)


# The Gemini request. Used by story().
def build_request(log_text: str, language: str, thinking: bool = True) -> dict:
    config = {"temperature": 0.3, "maxOutputTokens": 400, "responseMimeType": "application/json", "responseSchema": SCHEMA}
    if thinking:
        config["thinkingConfig"] = {"thinkingLevel": "minimal"}
    return {"systemInstruction": {"parts": [{"text": INSTRUCTIONS.format(language=LANGUAGE_NAMES[language])}]},
            "contents": [{"role": "user", "parts": [{"text": f"Today's log:\n{log_text}"}]}],
            "generationConfig": config}


# Reads Gemini's reply. Used by story().
def parse_response(reply: dict) -> str:
    import json
    try:
        parts = reply["candidates"][0]["content"]["parts"]
        text = json.loads("".join(part.get("text", "") for part in parts if not part.get("thought")))["summary"]
    except (KeyError, IndexError, TypeError, ValueError) as error:
        raise ValueError("no summary in the reply") from error
    text = " ".join(str(text).split())
    if not text:
        raise ValueError("empty summary")
    return text


# ---------- the paragraph ----------

# Writes (or reuses) today's paragraph. Kept apart from the route so tests can pass fakes.
def story(user_id: str, tz_offset: int, language: str, memory, now: datetime | None = None,
          clock=time.monotonic, read=None) -> dict:
    """{"story": text or None, "status": written | cached | empty | no_ai | quota | failed, "written_at": ISO or None}."""
    now = now or _now()
    start, end = day_window(now, tz_offset)
    questions_rows, (sessions, sos) = (read or _read)(user_id, start, end)
    frames = todays_frames(memory, sessions, start, end)
    if not questions_rows and not frames and not sos:
        return {"story": EMPTY[language], "status": "empty", "written_at": None}
    signature = (len(questions_rows), len(frames), len(sos), sum(1 for row in sos if row["acknowledged_at"]))
    key = (user_id, start, language)
    with _lock:
        cached = _cache.get(key)
    if cached and (cached["signature"] == signature or clock() - cached["clock"] < REWRITE_SECONDS):
        return {"story": cached["story"], "status": "cached", "written_at": cached["written_at"]}
    if not vision_provider.configured():
        return {"story": None, "status": "no_ai", "written_at": None}
    day = build_summary(questions_rows, sessions, sos, start, end, now, tz_offset)
    log_text = build_log(day, questions_rows, frames, tz_offset)
    try:
        text = vision_provider.generate(lambda thinking: build_request(log_text, language, thinking), parse_response)
    except VisionUnavailable as error:
        log.warning("Daily summary not written: %s", error)
        if cached:  # an older paragraph is better than none
            return {"story": cached["story"], "status": "cached", "written_at": cached["written_at"]}
        return {"story": None, "status": "quota" if error.reason == "quota" else "failed", "written_at": None}
    written_at = _iso(now)
    with _lock:
        _cache[key] = {"signature": signature, "clock": clock(), "story": text, "written_at": written_at}
    return {"story": text, "status": "written", "written_at": written_at}


# Today's rows from the database. Used by story().
def _read(user_id: str, start: datetime, end: datetime):
    return todays_questions(user_id, start, end), todays_sessions_and_sos(user_id, start, end)


# GET /api/v1/summary/story: the "Today, in words" paragraph on Overview (DailySummary.jsx).
@router.get("/summary/story")
def summary_story(request: Request, tz_offset: int = Query(0, ge=-840, le=840),
                  language: Literal["en", "ar", "fr"] = "en", user_id: str = Depends(signed_in_user_id)) -> dict:
    return story(user_id, tz_offset, language, MemoryClient(request.headers.get("cookie")))
