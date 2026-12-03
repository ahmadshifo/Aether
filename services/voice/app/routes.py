"""In-memory transport. No UploadFile: its multipart spool can write to disk."""
import asyncio
import os
from email import policy
from email.parser import BytesParser
from typing import get_args
import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from app import azure_voice
from app.schemas import Language, SynthesizeRequest, TtsRequest
from app.speech_provider import VoiceError, provider

router = APIRouter()
MAX_BODY = 2 * 1024 * 1024

# Reads the body with a size limit. Used by stt().
async def bounded_body(request):
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY:
            raise VoiceError("request_too_large", "Audio upload exceeds 2 MiB.", 413)
        body.extend(chunk)
    return bytes(body)

# Checks the uploaded WAV (16 kHz mono) and the language. Used by stt().
def parse_audio(body, content_type, lang):
    if content_type.startswith("multipart/form-data"):
        message = BytesParser(policy=policy.default).parsebytes(
            f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode() + body)
        if not message.is_multipart():
            raise VoiceError("invalid_audio", "Invalid multipart audio.", 422)
        fields = {}
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if name in fields or name not in ("audio", "lang"):
                raise VoiceError("invalid_request", "Send one audio and one lang field.", 422)
            fields[name] = part.get_payload(decode=True)
        body = fields.get("audio", b"")
        try:
            lang = fields.get("lang", b"en").decode("ascii")
        except (UnicodeError, AttributeError):
            lang = None
    elif content_type.split(";")[0] not in ("audio/wav", "audio/x-wav", "audio/m4a", "audio/mp4", "audio/mpeg", "audio/webm", "application/octet-stream"):
        raise VoiceError("unsupported_audio", "Send audio or multipart/form-data.", 415)
    if lang not in (*get_args(Language), "auto") or not body:
        raise VoiceError("invalid_request", "Provide audio and lang auto, en, ar or fr.", 422)
    return body, lang

# POST /tts: text -> WAV. Called through the AI backend's /api/v1/voice/tts by the phone.
# The Azure neural voice (human-sounding) is tried first; on any problem the local voice model answers instead.
@router.post("/api/v1/voice/tts")
async def tts(body: TtsRequest):
    if provider.role != "tts":
        raise VoiceError("wrong_service", "Use the voice gateway on port 8001.", 404)
    if azure_voice.available():
        try:
            audio = await azure_voice.synthesize(body.text, body.lang, body.speed)
            return Response(audio, media_type="audio/wav", headers={"Cache-Control": "no-store", "X-Voice": "azure"})
        except Exception as error:  # slow, refused or offline: never lose the answer, use the local voice
            azure_voice.failed()
            print(f"Azure voice unavailable ({type(error).__name__}); using the local voice for a minute.", flush=True)
    audio = await asyncio.to_thread(provider.tts, body.text, body.lang, body.speed)
    return Response(audio, media_type="audio/wav", headers={"Cache-Control": "no-store", "X-Voice": "local"})

# POST /synthesize: older name for tts.
@router.post("/api/v1/voice/synthesize", include_in_schema=False)
async def synthesize(body: SynthesizeRequest):
    return await tts(TtsRequest(text=body.text, lang=body.language))

# POST /stt: WAV -> text and its language. Called through /api/v1/voice/stt by the phone.
# Azure speech-to-text first (Lebanese Arabic ar-LB, English, French); on any problem the local Whisper model.
@router.post("/api/v1/voice/stt")
async def stt(request: Request):
    body = await bounded_body(request)
    content_type = request.headers.get("content-type", "")
    lang = request.query_params.get("lang", "en")
    if provider.role == "tts":
        audio, checked = parse_audio(body, content_type, lang)
        if checked != "auto" and azure_voice.stt_available():
            try:
                text = await azure_voice.recognize(audio, checked)
                return JSONResponse({"text": text, "lang": checked}, headers={"Cache-Control": "no-store", "X-Stt": "azure"})
            except Exception as error:  # slow, refused, offline or not a WAV: Whisper hears it instead
                azure_voice.stt_failed()
                print(f"Azure speech-to-text unavailable ({type(error).__name__}); using Whisper for a minute.", flush=True)
        try:
            async with httpx.AsyncClient(timeout=60, trust_env=False) as client:
                result = await client.post(os.getenv("STT_URL", "http://voice-stt:8001") + "/api/v1/voice/stt",
                    params={"lang": lang}, content=body, headers={"Content-Type": content_type})
            return Response(result.content, status_code=result.status_code,
                            media_type="application/json", headers={"Cache-Control": "no-store", "X-Stt": "whisper"})
        except httpx.HTTPError:
            raise VoiceError("stt_unavailable", "Local transcription is unavailable.") from None
    audio, lang = parse_audio(body, content_type, lang)
    text, detected = await asyncio.to_thread(provider.stt, audio, lang)
    return JSONResponse({"text": text, "lang": detected}, headers={"Cache-Control": "no-store"})

# GET /health: model ready? Used by the phone (through the backend) and npm start.
@router.get("/health", include_in_schema=False)
@router.get("/api/v1/voice/health")
async def health():
    ready = provider.model is not None
    stt_ready = ready if provider.role == "stt" else False
    if provider.role == "tts":
        try:
            async with httpx.AsyncClient(timeout=2, trust_env=False) as client:
                result = await client.get(os.getenv("STT_URL", "http://voice-stt:8001") + "/api/v1/voice/health")
                stt_ready = result.status_code == 200
        except httpx.HTTPError:
            pass
    return JSONResponse({"status": "ready" if ready and stt_ready else "loading",
        "role": provider.role, "model_ready": ready, "stt_ready": stt_ready,
        "model_failed": provider.failed, "languages": ["en", "ar", "fr"], "audio_storage": "memory_only"},
        status_code=200 if ready and stt_ready else 503, headers={"Cache-Control": "no-store"})
