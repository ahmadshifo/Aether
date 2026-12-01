# Mobile: phone app, streaming and voice (M1 · Hassan)

| Part | Folder | Runs on | What it does |
| --- | --- | --- | --- |
| **Phone app** | [`native/`](native/README.md) | Android and iPhone | Camera, voice questions, spoken answers, SOS, history, settings |
| **Streaming** | [`streaming/`](streaming/README.md) | Laptop, port 8889 | MediaMTX: receives the phone's live video and shares it with the dashboard and the multimedia service |
| **Voice service** | [`voice-service/`](voice-service/) | Laptop, Docker, port 8001 | Local text to speech (Supertonic) and speech to text (faster-whisper) |

## How the phone part works

1. The app sends the camera to MediaMTX over **WebRTC (WHIP)**.
2. The user speaks a question. The **phone's own speech recognition** (Android
   and iPhone) turns it into text.
3. The app sends the text to the AI backend (`POST /api/v1/ask`, port 8002).
4. The answer is spoken with the **local voice service** (natural voice from
   Docker). If that is unavailable, the phone's built-in voice is used.

The voice service runs in Docker from the root `docker-compose.yml` as two
containers, `voice-tts` and `voice-stt`. Audio is handled in memory only and is
never saved. No API key is needed.

```powershell
Invoke-RestMethod http://127.0.0.1:8001/api/v1/voice/health
docker compose logs --tail 30 voice-tts voice-stt
```

Setup, phone builds and connection steps are in the [main README](../README.md#set-it-up)
and the full guide [docs/SETUP.md](../docs/SETUP.md).
