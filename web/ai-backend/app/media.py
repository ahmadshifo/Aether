"""Member 2: who may send or watch a phone's live video.

MediaMTX (port 8889) asks POST /api/v1/media/auth before every publish or watch (authMethod: http in
mobile/streaming/mediamtx.yml). Without this, anyone on the same Wi-Fi who knew a session ID could watch it.

1. The signed-in phone or dashboard asks POST /api/v1/media/token for its own session.
2. It sends that token to MediaMTX as "Authorization: Bearer <token>".
3. MediaMTX passes the token here; it is accepted only for that session, that action and 60 seconds.

The multimedia service reads frames over RTSP from this PC (127.0.0.1) and needs no token.
"""

import base64
import hashlib
import hmac
import ipaddress
import json
import re
import time
import uuid
from contextlib import closing
from typing import Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel

from app.auth import JWT_SECRET, ApiError, _connect, signed_in_user_id

router = APIRouter(prefix="/api/v1/media", tags=["media"])

TOKEN_SECONDS = 60  # only needed to open the connection; an open stream keeps going after it expires
PATH = re.compile(r"^live/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$")
_KEY = hashlib.sha256(b"aether-media:" + JWT_SECRET.encode()).digest()


# ---------- signed tokens ----------

# Base64 without padding (URL safe).
def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


# Reverses _b64.
def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# A signed 60-second token for one session and action. Used by token().
def make_token(session_id: str, action: str, now: float | None = None) -> str:
    payload = json.dumps({"s": session_id, "a": action, "e": int((now or time.time()) + TOKEN_SECONDS)},
                         separators=(",", ":")).encode()
    return _b64(payload) + "." + _b64(hmac.new(_KEY, payload, hashlib.sha256).digest())


# Checks a token's signature, session, action and expiry. Used by media_allowed.
def token_allows(token: str, session_id: str, action: str, now: float | None = None) -> bool:
    try:
        body, signature = token.split(".")
        payload = _unb64(body)
        if not hmac.compare_digest(_unb64(signature), hmac.new(_KEY, payload, hashlib.sha256).digest()):
            return False
        claims = json.loads(payload)
        return claims["s"] == session_id and claims["a"] == action and claims["e"] >= (now or time.time())
    except (ValueError, KeyError, TypeError):
        return False


# True for 127.0.0.1 / ::1 (this PC). Used by media_allowed and auth().
def _loopback(ip: str | None) -> bool:
    try:
        return ip is not None and ipaddress.ip_address(ip.split("%")[0]).is_loopback
    except ValueError:
        return False


# ---------- routes ----------

# Body of POST /media/token.
class TokenRequest(BaseModel):
    session_id: uuid.UUID
    action: Literal["read", "publish"]


# POST /api/v1/media/token: the phone (publish) or dashboard (read) asks for a video key.
@router.post("/token")
def token(body: TokenRequest, user_id: str = Depends(signed_in_user_id)) -> dict:
    """A 60-second key for this account's own session: "publish" for the phone, "read" for the dashboard."""
    session_id = str(body.session_id)
    with closing(_connect()) as conn, conn.cursor() as cur:
        cur.execute("SELECT user_id FROM sessions WHERE session_id = %s", (session_id,))
        row = cur.fetchone()
    owner = row["user_id"] if row else None
    # The phone may publish before its Start reaches the server (no row yet); watching needs the account's session.
    if (body.action == "read" and owner != user_id) or (row and owner not in (None, user_id)):
        raise ApiError(403, "session_not_yours", "This camera session belongs to another account.")
    return {"token": make_token(session_id, body.action), "expires_in": TOKEN_SECONDS}


# What MediaMTX sends to /media/auth for each publish or watch.
class MediaCheck(BaseModel):
    action: str = ""
    path: str = ""
    protocol: str = ""
    ip: str = ""
    token: str = ""


# The rule: RTSP reads and the admin API from this PC, else a valid token. Used by auth().
def media_allowed(check: MediaCheck) -> bool:
    # The multimedia service on this PC reads every stream over RTSP to pick frames, and it and the status page
    # list the streams through MediaMTX's admin API (127.0.0.1:9997, never reachable from the Wi-Fi).
    if _loopback(check.ip) and (check.action == "api" or (check.action == "read" and check.protocol == "rtsp")):
        return True
    match = PATH.match(check.path)
    return (check.action in ("read", "publish") and match is not None
            and token_allows(check.token, match.group(1), check.action))


# POST /api/v1/media/auth: MediaMTX asks before every publish or watch.
@router.post("/auth", include_in_schema=False)
def auth(check: MediaCheck, request: Request) -> Response:
    """Called only by MediaMTX on this PC: 200 lets the publish/watch through, 401 refuses it."""
    if not _loopback(request.client.host if request.client else None):
        return Response(status_code=403)
    return Response(status_code=200 if media_allowed(check) else 401)
