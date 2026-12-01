"""Member 2: names what is close ahead, for the phone's spoken obstacle warning.

When the depth sensor finds something within two meters, the phone first buzzes, then sends one small picture
and the measured distance to POST /api/v1/obstacle. Gemini names the thing at the centre ("a closed door",
"a chair in the way"), and the phone says "Careful: a closed door straight ahead, about 80 centimeters away."

Nothing is saved: the picture is face-blurred in memory, sent once and dropped. When the AI is slow, busy or
unsure, the phone says the distance alone ("Careful: something about 80 centimeters ahead"). The warning never
says a way is safe.
"""

import base64
import json
import time
import uuid
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field

from app import vision_provider
from app.auth import ApiError, signed_in_user_id
from app.depth import DepthSnapshot, _private_jpeg, spoken_distance
from app.routes import _check_session_owner

router = APIRouter(prefix="/api/v1", tags=["obstacle"])

MIN_SECONDS_BETWEEN = 4.0  # one AI call per account at most every 4 s, to protect the daily quota
_last_call: dict[str, float] = {}

PROMPT = """You help a blind person walking with a phone camera. The phone's depth sensor found something
close at the centre of this picture. Name ONLY that thing, in {language}, in two to six words, with its state
when it matters: "a closed door", "an open door", "a chair in the way", "a wall", "stairs going down",
"a person standing", "a table edge", "a pole". Faces are blurred on purpose: never say who a person is.
Never say anything is safe. If the centre is unclear, dark, blurry or you are not sure, return an empty name.
Also say where it mostly is: "ahead", "left" or "right"."""

SCHEMA = {
    "type": "OBJECT",
    "properties": {"name": {"type": "STRING"}, "side": {"type": "STRING", "enum": ["ahead", "left", "right"]}},
    "required": ["name", "side"],
}

LANGUAGE_NAMES = {"en": "English", "ar": "Arabic (simple Modern Standard Arabic)", "fr": "French"}

SIDE = {
    "en": {"ahead": "straight ahead", "left": "ahead on your left", "right": "ahead on your right"},
    "fr": {"ahead": "droit devant", "left": "devant, sur votre gauche", "right": "devant, sur votre droite"},
    "ar": {"ahead": "أمامك مباشرة", "left": "أمامك إلى اليسار", "right": "أمامك إلى اليمين"},
}


# Used by obstacle() when Gemini named the thing.
def warning_text(name: str, side: str, distance: str, language: str) -> str:
    """'Careful: a closed door straight ahead, about 80 centimeters away.' in the user's language."""
    where = SIDE[language].get(side, SIDE[language]["ahead"])
    if language == "fr":
        return f"Attention : {name}, {where}, à environ {distance}."
    if language == "ar":
        return f"انتبه: {name} {where}، على بعد نحو {distance}."
    return f"Careful: {name} {where}, about {distance} away."


# "Careful: something ahead" when the thing could not be named. Used by obstacle().
def distance_only(distance: str, language: str) -> str:
    if language == "fr":
        return f"Attention : quelque chose devant vous, à environ {distance}."
    if language == "ar":
        return f"انتبه: يوجد شيء أمامك على بعد نحو {distance}."
    return f"Careful: something ahead, about {distance} away."


# Asks Gemini what is at the centre and on which side. Used by obstacle().
def _name(jpeg: bytes, language: str) -> tuple[str, str]:
    # The Gemini request body.
    def build(thinking):
        config = {"responseMimeType": "application/json", "responseSchema": SCHEMA,
                  "temperature": 0, "maxOutputTokens": 60}
        if thinking:
            config["thinkingConfig"] = {"thinkingLevel": "minimal"}
        return {"systemInstruction": {"parts": [{"text": PROMPT.format(language=LANGUAGE_NAMES[language])}]},
                "contents": [{"role": "user", "parts": [
                    {"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(jpeg).decode("ascii")}}]}],
                "generationConfig": config}

    # Reads Gemini's reply: (name, side), or blanks when unsure.
    def parse(reply):
        try:
            parts = reply["candidates"][0]["content"]["parts"]
            data = json.loads("".join(p.get("text", "") for p in parts if not p.get("thought")))
            name = " ".join(str(data.get("name", "")).split())[:60].rstrip(".")
            side = data.get("side") if data.get("side") in ("ahead", "left", "right") else "ahead"
            return name, side
        except (KeyError, IndexError, TypeError, ValueError):
            return "", "ahead"

    return vision_provider.generate(build, parse)


# ---------- route ----------

# Body of POST /obstacle sent by the phone when something is under 2 m.
class ObstacleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: uuid.UUID
    language: Literal["en", "ar", "fr"]
    near_m: float = Field(ge=0.2, le=5.0)
    depth: DepthSnapshot


# POST /api/v1/obstacle: the spoken nearby warning (phone's controller.ts).
@router.post("/obstacle")
def obstacle(body: ObstacleRequest, user_id: str = Depends(signed_in_user_id)) -> dict:
    """{"warning": spoken sentence, "named": whether the AI named the thing}."""
    _check_session_owner(str(body.session_id), user_id)
    distance = spoken_distance(body.near_m, body.language)
    fallback = {"warning": distance_only(distance, body.language), "named": False}
    now = time.monotonic()
    if now - _last_call.get(user_id, -1e9) < MIN_SECONDS_BETWEEN or not vision_provider.configured():
        return fallback
    if not body.depth.fresh_at(datetime.now(UTC)):
        raise ApiError(400, "stale_picture", "The picture is too old for a warning.")
    _last_call[user_id] = now
    try:
        jpeg = _private_jpeg(body.depth)  # faces blurred before anything leaves this PC
        name, side = _name(jpeg, body.language)
    except Exception:
        return fallback
    if not name or any(word in name.lower() for word in ("safe", "sûr", "sans danger", "آمن")):
        return fallback
    return {"warning": warning_text(name, side, distance, body.language), "named": True}
