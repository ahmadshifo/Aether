# Voice service (M1 · Hassan)

Local speech service on port **8001**: text to speech with Supertonic and speech
to text with faster-whisper. It runs in Docker from the root `docker-compose.yml`
as two containers, `voice-tts` and `voice-stt`.

- Audio is handled in memory only and is never saved.
- No API key is needed; the models run on the laptop.
- If the service is busy or still loading, the phone falls back to its own voice.

The first start downloads the models, so it can take a few minutes.

## Check it

```powershell
Invoke-RestMethod http://127.0.0.1:8001/api/v1/voice/health
```

```powershell
docker compose logs --tail 30 voice-tts voice-stt
```

After changing this service, rebuild it with `npm.cmd start -- --build-services`
from the repository root.
