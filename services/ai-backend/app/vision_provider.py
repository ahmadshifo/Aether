"""Member 2: ask a vision AI (Google Gemini) about the real camera frames and get one short, safe answer.

The assistant (app/assistant.py) finds the frames; this module sends them with the question and returns
(answer text, uncertain). It never answers without pictures, and the instructions below forbid guessing,
identifying people, or saying that a path is safe.

Settings (services/ai-backend/.env):
- GEMINI_API_KEY   the key from Google AI Studio (never commit it)
- GEMINI_MODEL     default gemini-3.1-flash-lite (fast and cheap; free tier about 15 a minute, 500 a day)
- AI_PROVIDER      gemini (the only one wired up today)

Errors raise VisionUnavailable with a reason the assistant turns into an honest spoken message:
"no_key" (not set up), "quota" (free-tier limit reached), "failed" (network or AI error).
"""

import base64
import json
import logging
import os
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed, wait

log = logging.getLogger("ai.vision")

# The AI gets at most BUDGET_SECONDS in total (retries included); after that the user hears "I couldn't get an
# answer". One request is given REQUEST_SECONDS: Gemini answers in about 1 s, but a request sometimes hangs for
# 12-24 s (measured 2026-12-02), so a stuck one is dropped and asked again instead of waited for.
BUDGET_SECONDS = 15.0
REQUEST_SECONDS = 6.0
API = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
# What the user hears when the lens is covered (the assistant also says it without asking the AI).
BLOCKED = {
    "en": "There is something blocking my view. Please remove it from the front of the camera.",
    "ar": "هناك شيء يحجب رؤيتي. أبعده من أمام الكاميرا من فضلك.",
    "fr": "Quelque chose bloque ma vue. Retirez-le de devant la caméra, s'il vous plaît.",
}
LANGUAGE_NAMES = {"en": "English", "ar": "Arabic (simple, Levantine-friendly Modern Standard Arabic)", "fr": "French"}

INSTRUCTIONS = """You are Aether, a visual assistant for a blind or low-vision person. They hold a phone camera
and ask you about what it sees. You get their question and one to three camera pictures, each labelled with
when it was taken. Faces in the pictures are blurred on purpose.

Answer rules:
- Answer in {language}, in one to three short spoken sentences (at most 45 words). No lists, no markdown.
- Only say what is clearly visible in the pictures. Never invent or guess objects, text, amounts or colours.
- Be specific, not vague. For each important thing say:
  where it is from the user's point of view (on your left, on your right, straight ahead, near, far), and
  its state when it matters: a door is open, closed or half open; a chair is upright, tipped over or in the
  way; a drawer or window is open or closed; a light or screen is on or off; a cup is full or empty;
  stairs go up or down. Say "a closed door straight ahead", not just "a door".
- Distance: always say how far the main thing straight ahead is.
  With a "Measured picture", use its measured distance: the phone's depth sensor measured it from the phone to
  whatever is at the exact centre of that picture. If one clear object or surface fills its exact centre, name
  it with its state and that distance, using exactly the words given, like "There is a closed door straight
  ahead, about 1.5 meters away." Never use it when the centre is empty space, glass, a reflection or an opening
  (an open doorway or window is measured to what is behind it).
  Without a Measured picture there is no measurement, so any distance is your estimate from the picture: give
  it only for that one main thing, in round numbers, and ALWAYS say it is estimated, in the answer's language:
  English "roughly 2 meters away (estimated)", Arabic "على بعد مترين تقريباً (تقدير)", French "à environ
  2 mètres (estimation)". If you cannot judge it at all, give no distance rather than guess.
- Reading: read the important text word for word. If it is too small, blurry or cut off, say so and suggest
  moving the phone closer or holding it steady.
- Money: name the currency and the value only if the note or coin is clearly visible.
- Colours: name the main colour simply (dark blue, light grey) and mention patterns.
- Finding an object: say where it is in the picture, or that you can't see it. For older pictures, say when
  they were taken ("about two minutes ago").
- Obstacles and walking: mention steps, edges, doors, poles, people, vehicles and objects in the way. Never
  say a path, crossing or stairs are safe; describe what you see and let the user decide.
- People: you may say "a person" and what they are doing; never guess who they are, their age, gender,
  ethnicity or mood from their face.
- If a picture is almost black or covered (a finger, hand or object over the lens), answer exactly:
  "{blocked}" and set uncertain to true.
- If the pictures are blurry or don't show what was asked, say that plainly and suggest how to point the
  camera, and set uncertain to true.
- Set uncertain to true whenever you are not sure; false only when the answer is clearly visible."""

SCHEMA = {
    "type": "OBJECT",
    "properties": {"answer": {"type": "STRING"}, "uncertain": {"type": "BOOLEAN"}},
    "required": ["answer", "uncertain"],
}


# ---------- talking to Gemini ----------

# Raised when Gemini can't answer (no_key, quota, failed). Turned into a spoken message by assistant.py.
class VisionUnavailable(RuntimeError):
    def __init__(self, reason: str, detail: str = ""):
        super().__init__(f"{reason}: {detail}" if detail else reason)
        self.reason = reason


# True when a Gemini key is set. Used by assistant.py, depth.py and status.py.
def configured() -> bool:
    return os.getenv("AI_PROVIDER", "gemini").strip().lower() == "gemini" and bool(os.getenv("GEMINI_API_KEY", "").strip())


# Used by build_request.
def _when(seconds: float) -> str:
    """How long before the answer a picture was taken, in words the model can repeat."""
    if seconds <= 1:
        return "just now"
    if seconds < 90:
        return f"{round(seconds)} seconds ago"
    if seconds < 90 * 60:
        return f"about {round(seconds / 60)} minutes ago"
    return f"about {round(seconds / 3600)} hours ago"


# The Gemini request: instructions, question and pictures. Used by ask().
def build_request(question: str, language: str, pictures: list[tuple[bytes, float]], thinking: bool = True,
                  measured: tuple[bytes, str] | None = None) -> dict:
    """The Gemini request body. pictures: (JPEG bytes, seconds since it was taken), newest first.
    measured: (face-blurred JPEG, distance in words) from the phone's depth sensor, for its exact centre."""
    parts = [{"text": f"Question: {question.strip()}"}]
    if measured:
        parts.append({"text": f"Measured picture, taken when the question was asked. The phone's depth sensor "
                              f"measured about {measured[1]} from the phone to whatever is at its exact centre:"})
        parts.append({"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(measured[0]).decode()}})
    for number, (jpeg, seconds) in enumerate(pictures, start=1):
        parts.append({"text": f"Picture {number}, taken {_when(seconds)}:"})
        parts.append({"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(jpeg).decode()}})
    config = {"temperature": 0.2, "maxOutputTokens": 300, "responseMimeType": "application/json",
              "responseSchema": SCHEMA}
    if thinking:
        config["thinkingConfig"] = {"thinkingLevel": "minimal"}  # short answers: keep it fast and cheap
    return {
        "systemInstruction": {"parts": [{"text": INSTRUCTIONS.format(language=LANGUAGE_NAMES.get(language, "English"),
                                                                 blocked=BLOCKED.get(language, BLOCKED["en"]))}]},
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": config,
    }


# Used by ask(), history_answer.py and obstacle.py.
def parse_response(body: dict) -> tuple[str, bool]:
    """(answer, uncertain) from Gemini's reply. Raises VisionUnavailable when there is no usable answer."""
    candidates = body.get("candidates") or []
    if not candidates:
        reason = (body.get("promptFeedback") or {}).get("blockReason", "no answer")
        raise VisionUnavailable("failed", f"blocked: {reason}")
    text = "".join(part.get("text", "") for part in (candidates[0].get("content") or {}).get("parts", [])
                   if not part.get("thought"))
    try:
        data = json.loads(text)
        answer = str(data["answer"]).strip()
    except (ValueError, KeyError, TypeError):
        raise VisionUnavailable("failed", "unreadable answer") from None
    if not answer:
        raise VisionUnavailable("failed", "empty answer")
    return answer, bool(data.get("uncertain", True))


# One HTTP call to Gemini. Used by _race.
def _post(model: str, key: str, body: dict, timeout: float) -> dict:
    request = urllib.request.Request(API.format(model=model), data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "x-goog-api-key": key})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.load(response)


# Gemini usually answers in about 1 s (10 calls on 2026-12-02: median 1.6 s, 7 of 10 under 2 s) but some requests
# hang for 12-24 s. If no answer after HEDGE_SECONDS, the same question is sent once more and whichever answer
# comes first wins, so a stuck request costs about 1.5 s instead of 20 s. (Was 3.5 s; a backup only happens on a
# slow request, so it uses a little more of the daily quota.)
HEDGE_SECONDS = float(os.getenv("GEMINI_HEDGE_SECONDS", "1.5"))
_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="gemini")


# Used by generate().
def _race(model: str, key: str, body: dict, timeout: float) -> dict:
    """_post, plus one backup copy of the request if the first is slow. The first success wins."""
    first = _pool.submit(_post, model, key, body, timeout)
    wait([first], timeout=HEDGE_SECONDS)
    if first.done():
        # Answered or failed fast (quota, busy, network timeout): the caller's normal retry rules apply.
        return first.result()
    backup = _pool.submit(_post, model, key, body, max(timeout - HEDGE_SECONDS, 1.0))
    error: BaseException | None = None
    for done in as_completed((first, backup)):
        try:
            return done.result()
        except BaseException as failure:  # noqa: BLE001 - re-raised below when both copies fail
            error = failure
    raise error  # type: ignore[misc]


# Camera question -> short answer. Used by assistant.describe.
def ask(question: str, language: str, pictures: list[tuple[bytes, float]],
        measured: tuple[bytes, str] | None = None) -> tuple[str, bool]:
    """One short answer about the pictures, in the user's language."""
    return generate(lambda thinking: build_request(question, language, pictures, thinking, measured), parse_response)


# Used by ask(), history_answer.py, depth.py and obstacle.py.
def generate(make_body, parse):
    """Sends make_body(thinking) to Gemini within the time budget and returns parse(reply).
    Shared by camera questions (ask) and questions about the past (app/history_answer.py)."""
    if not configured():
        raise VisionUnavailable("no_key")
    key, model = os.environ["GEMINI_API_KEY"].strip(), os.getenv("GEMINI_MODEL", "gemini-3.1-flash-lite").strip()
    thinking, deadline = True, time.monotonic() + BUDGET_SECONDS
    for attempt in range(3):
        left = deadline - time.monotonic()
        if left < 2:
            break
        try:
            return parse(_race(model, key, make_body(thinking), min(left, REQUEST_SECONDS)))
        except urllib.error.HTTPError as error:
            detail = error.read().decode(errors="replace")[:300]
            if error.code == 429:
                raise VisionUnavailable("quota", detail) from None
            if error.code == 400 and thinking and "thinking" in detail.lower():
                thinking = False  # this model doesn't take a thinking setting: ask again without it
                continue
            if error.code in (500, 502, 503, 504) and attempt < 2:
                continue  # Google's side was busy: one quick retry
            log.warning("Gemini answered HTTP %s", error.code)
            raise VisionUnavailable("failed", f"HTTP {error.code}") from None
        except (urllib.error.URLError, OSError) as error:
            log.warning("Gemini transport failed: %s", type(error).__name__)
            # One retry within the shared deadline, not an unlimited wait or a
            # retry on quota/authentication errors. A slow network is not no AI.
            if attempt < 1 and deadline - time.monotonic() >= 2:
                continue
            raise VisionUnavailable("failed", type(error).__name__) from None
        except ValueError as error:
            log.warning("Gemini returned an invalid response: %s", type(error).__name__)
            raise VisionUnavailable("failed", type(error).__name__) from None
        except VisionUnavailable as error:
            log.warning("Gemini gave no usable answer: %s", error)
            raise
    raise VisionUnavailable("failed", "no answer after retries")
