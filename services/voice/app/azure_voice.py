"""Azure neural voices: the main voice for answers, human-sounding in English, Lebanese Arabic and French.

POST /api/v1/voice/tts tries Azure first (routes.py). When Azure is not set up, is slow, refuses the request or
the internet is down, the local voice model answers instead, so the user always hears the answer. After a failure
Azure is skipped for COOL_DOWN_SECONDS, so a broken connection does not slow every answer.

Settings (root .env, read by docker-compose for the voice-tts container; the key never leaves the laptop):
- AZURE_SPEECH_KEY     the Speech resource's key (free F0 tier)
- AZURE_SPEECH_REGION  its region, e.g. francecentral
- AZURE_VOICE_EN / AZURE_VOICE_AR / AZURE_VOICE_FR   optional other voice names
"""

import os
import time
from xml.sax.saxutils import escape

import httpx

# Chosen by Mhmd on 2026-12-02: Layla (Lebanese Arabic) and Denise (French), standard voices of about 1 s a
# sentence. The HD voice (Seraphina) was dropped: slower (about 2 s) and unclear how it counts against the free quota.
VOICES = {"en": "en-US-AvaMultilingualNeural", "ar": "ar-LB-LaylaNeural", "fr": "fr-FR-DeniseNeural"}
LOCALES = {"en": "en-US", "ar": "ar-LB", "fr": "fr-FR"}
TIMEOUT_SECONDS = 3.0      # longer than this and the local voice is about as fast
COOL_DOWN_SECONDS = 60.0   # after a failure, use the local voice for this long before trying Azure again

_skip_until = 0.0


# True when a key and region are set and Azure has not just failed.
def available(clock=time.monotonic) -> bool:
    return bool(os.getenv("AZURE_SPEECH_KEY", "").strip() and os.getenv("AZURE_SPEECH_REGION", "").strip()) \
        and clock() >= _skip_until


# Remembers a failure so the next answers go straight to the local voice for a while.
def failed(clock=time.monotonic) -> None:
    global _skip_until
    _skip_until = clock() + COOL_DOWN_SECONDS


# The SSML request: the voice for the language and the user's speaking speed (1.0 = normal). Multilingual and HD
# voices are told which language to speak (<lang>), so Seraphina speaks Lebanese Arabic, not German.
def build_ssml(text: str, lang: str, speed: float) -> str:
    voice = os.getenv(f"AZURE_VOICE_{lang.upper()}", "").strip() or VOICES[lang]
    rate = f"{round((speed - 1.0) * 100):+d}%"
    spoken = f"<prosody rate='{rate}'>{escape(text)}</prosody>"
    if "Multilingual" in voice or "DragonHD" in voice:
        spoken = f"<lang xml:lang='{LOCALES[lang]}'>{spoken}</lang>"
    return (f"<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='{LOCALES[lang]}'>"
            f"<voice name='{escape(voice)}'>{spoken}</voice></speak>")


# ---------- speech-to-text ----------
# The recorded question (16 kHz WAV from the phone) is sent to Azure's short-audio recognition in the app's language
# (ar-LB for Lebanese Arabic). On any problem the local Whisper model answers instead (routes.py), and Azure
# speech-to-text is skipped for COOL_DOWN_SECONDS. Free tier: 5 audio hours a month, one request at a time.
STT_TIMEOUT_SECONDS = 4.0
_stt_skip_until = 0.0


# True when a key and region are set and Azure speech-to-text has not just failed.
def stt_available(clock=time.monotonic) -> bool:
    return bool(os.getenv("AZURE_SPEECH_KEY", "").strip() and os.getenv("AZURE_SPEECH_REGION", "").strip()) \
        and clock() >= _stt_skip_until


# Remembers a speech-to-text failure so the next questions go straight to Whisper for a while.
def stt_failed(clock=time.monotonic) -> None:
    global _stt_skip_until
    _stt_skip_until = clock() + COOL_DOWN_SECONDS


# WAV -> the words, or "" when Azure heard no speech. Raises on any problem; the caller falls back to Whisper.
async def recognize(wav: bytes, lang: str, client: httpx.AsyncClient | None = None) -> str:
    if not wav.startswith(b"RIFF"):
        raise ValueError("Azure short-audio recognition needs a WAV recording")
    region = os.environ["AZURE_SPEECH_REGION"].strip()
    url = (f"https://{region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1"
           f"?language={LOCALES[lang]}&format=simple&profanity=raw")
    headers = {"Ocp-Apim-Subscription-Key": os.environ["AZURE_SPEECH_KEY"].strip(),
               "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000", "Accept": "application/json"}
    if client is None:
        async with httpx.AsyncClient(timeout=STT_TIMEOUT_SECONDS, trust_env=False) as own:
            response = await own.post(url, content=wav, headers=headers)
    else:
        response = await client.post(url, content=wav, headers=headers)
    if response.status_code != 200:
        raise RuntimeError(f"Azure speech-to-text HTTP {response.status_code}")
    result = response.json()
    status = result.get("RecognitionStatus")
    if status == "Success":
        return str(result.get("DisplayText", "")).strip()
    if status in ("NoMatch", "InitialSilenceTimeout", "BabbleTimeout"):
        return ""  # no speech heard: an honest empty result, not a failure
    raise RuntimeError(f"Azure speech-to-text status {status}")


# ---------- text-to-speech ----------

# Text -> WAV (24 kHz, 16-bit, mono) from Azure. Raises on any problem; the caller falls back to the local voice.
async def synthesize(text: str, lang: str, speed: float, client: httpx.AsyncClient | None = None) -> bytes:
    region = os.environ["AZURE_SPEECH_REGION"].strip()
    headers = {"Ocp-Apim-Subscription-Key": os.environ["AZURE_SPEECH_KEY"].strip(),
               "Content-Type": "application/ssml+xml",
               "X-Microsoft-OutputFormat": "riff-24khz-16bit-mono-pcm",
               "User-Agent": "aether-voice"}
    url = f"https://{region}.tts.speech.microsoft.com/cognitiveservices/v1"
    body = build_ssml(text, lang, speed).encode("utf-8")
    if client is None:
        async with httpx.AsyncClient(timeout=TIMEOUT_SECONDS, trust_env=False) as own:
            response = await own.post(url, content=body, headers=headers)
    else:
        response = await client.post(url, content=body, headers=headers)
    if response.status_code != 200 or not response.content.startswith(b"RIFF"):
        raise RuntimeError(f"Azure voice HTTP {response.status_code}")
    return response.content
