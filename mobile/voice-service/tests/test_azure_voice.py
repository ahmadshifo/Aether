"""Azure voice first, local voice as backup (no network: Azure and the local model are faked)."""
import asyncio
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient

from app import azure_voice, routes
from app.main import app


@pytest.fixture(autouse=True)
def azure_settings(monkeypatch):
    monkeypatch.setenv("AZURE_SPEECH_KEY", "test-key")
    monkeypatch.setenv("AZURE_SPEECH_REGION", "francecentral")
    azure_voice._skip_until = azure_voice._stt_skip_until = 0.0
    yield
    azure_voice._skip_until = azure_voice._stt_skip_until = 0.0


def test_ssml_uses_the_lebanese_voice_the_speed_and_escapes_text():
    ssml = azure_voice.build_ssml("Door <open> & close", "ar", 1.2)
    assert "ar-LB-LaylaNeural" in ssml and "xml:lang='ar-LB'" in ssml and "<lang " not in ssml
    assert "rate='+20%'" in ssml and "Door &lt;open&gt; &amp; close" in ssml


def test_a_multilingual_voice_is_told_which_language_to_speak(monkeypatch):
    monkeypatch.setenv("AZURE_VOICE_AR", "de-DE-Seraphina:DragonHDLatestNeural")
    assert "<lang xml:lang='ar-LB'>" in azure_voice.build_ssml("مرحبا", "ar", 1.0)


def test_french_uses_denise_without_a_language_switch():
    ssml = azure_voice.build_ssml("Bonjour", "fr", 1.0)
    assert "fr-FR-DeniseNeural" in ssml and "<lang " not in ssml and "rate='+0%'" in ssml


def test_synthesize_asks_azure_for_a_wav_with_the_key_in_a_header():
    seen = {}

    def handler(request):
        seen.update(url=str(request.url), key=request.headers["Ocp-Apim-Subscription-Key"],
                    fmt=request.headers["X-Microsoft-OutputFormat"])
        return httpx.Response(200, content=b"RIFF....WAVEdata")

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await azure_voice.synthesize("Hello", "en", 1.0, client)

    assert asyncio.run(run()).startswith(b"RIFF")
    assert seen["url"] == "https://francecentral.tts.speech.microsoft.com/cognitiveservices/v1"
    assert seen["key"] == "test-key" and seen["fmt"] == "riff-24khz-16bit-mono-pcm"


def test_without_a_key_only_the_local_voice_is_used(monkeypatch):
    monkeypatch.setenv("AZURE_SPEECH_KEY", "")
    assert not azure_voice.available()


def test_the_route_uses_azure_first_and_the_local_voice_when_azure_fails():
    client = TestClient(app)
    with patch.object(routes.provider, "role", "tts"), \
         patch.object(routes.provider, "tts", return_value=b"RIFFlocal") as local, \
         patch.object(azure_voice, "synthesize", side_effect=[b"RIFFazure", RuntimeError("down")]) as azure:
        first = client.post("/api/v1/voice/tts", json={"text": "Hi", "lang": "en"})
        assert first.headers["X-Voice"] == "azure" and first.content == b"RIFFazure"
        second = client.post("/api/v1/voice/tts", json={"text": "Hi", "lang": "en"})
        assert second.headers["X-Voice"] == "local" and second.content == b"RIFFlocal"
        third = client.post("/api/v1/voice/tts", json={"text": "Hi", "lang": "en"})
        assert third.headers["X-Voice"] == "local"     # Azure is skipped for a minute after failing
        assert azure.call_count == 2 and local.call_count == 2


# ---------- speech-to-text ----------

def wav():
    import io as _io, wave as _wave
    buffer = _io.BytesIO()
    with _wave.open(buffer, "wb") as out:
        out.setnchannels(1); out.setsampwidth(2); out.setframerate(16000); out.writeframes(b"\0\0" * 8000)
    return buffer.getvalue()


def test_recognize_sends_the_recording_in_lebanese_arabic_and_reads_the_words():
    seen = {}

    def handler(request):
        seen.update(url=str(request.url), type=request.headers["Content-Type"], key=request.headers["Ocp-Apim-Subscription-Key"])
        return httpx.Response(200, json={"RecognitionStatus": "Success", "DisplayText": "شو في قدامي؟"})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await azure_voice.recognize(wav(), "ar", client)

    assert asyncio.run(run()) == "شو في قدامي؟"
    assert seen["url"].startswith("https://francecentral.stt.speech.microsoft.com/") and "language=ar-LB" in seen["url"]
    assert seen["type"].startswith("audio/wav") and seen["key"] == "test-key"


def test_no_speech_is_an_empty_answer_not_a_failure():
    async def run():
        transport = httpx.MockTransport(lambda request: httpx.Response(200, json={"RecognitionStatus": "NoMatch"}))
        async with httpx.AsyncClient(transport=transport) as client:
            return await azure_voice.recognize(wav(), "en", client)
    assert asyncio.run(run()) == ""


def test_the_stt_route_uses_azure_first_and_whisper_when_azure_fails():
    client = TestClient(app)

    class Whisper:
        def __init__(self, *args, **kwargs): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): return False
        async def post(self, *args, **kwargs): return httpx.Response(200, json={"text": "from whisper", "lang": "en"})

    with patch.object(routes.provider, "role", "tts"), patch.object(routes.httpx, "AsyncClient", Whisper), \
         patch.object(azure_voice, "recognize", side_effect=["from azure", RuntimeError("down")]) as azure:
        first = client.post("/api/v1/voice/stt?lang=en", content=wav(), headers={"Content-Type": "audio/wav"})
        assert first.headers["X-Stt"] == "azure" and first.json() == {"text": "from azure", "lang": "en"}
        second = client.post("/api/v1/voice/stt?lang=en", content=wav(), headers={"Content-Type": "audio/wav"})
        assert second.headers["X-Stt"] == "whisper" and second.json()["text"] == "from whisper"
        third = client.post("/api/v1/voice/stt?lang=en", content=wav(), headers={"Content-Type": "audio/wav"})
        assert third.headers["X-Stt"] == "whisper"          # Azure speech-to-text skipped for a minute
        assert azure.call_count == 2


def test_auto_language_goes_to_whisper_because_azure_needs_the_language():
    client = TestClient(app)

    class Whisper:
        def __init__(self, *args, **kwargs): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *args): return False
        async def post(self, *args, **kwargs): return httpx.Response(200, json={"text": "hi", "lang": "fr"})

    with patch.object(routes.provider, "role", "tts"), patch.object(routes.httpx, "AsyncClient", Whisper), \
         patch.object(azure_voice, "recognize") as azure:
        reply = client.post("/api/v1/voice/stt?lang=auto", content=wav(), headers={"Content-Type": "audio/wav"})
    assert reply.headers["X-Stt"] == "whisper" and not azure.called
