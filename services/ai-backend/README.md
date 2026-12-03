# AI backend (M2 · Mhmd)

FastAPI service on port **8002**. It answers the user's questions from real camera
frames, and keeps the Q&A history, logins, alerts, SOS and the caregiver's live talk.

## How a question is answered

When the phone sends a question to `POST /api/v1/ask`, the backend:

1. Decides what kind of question it is: about **now** (latest frame), the **last
   few seconds** (recent frames) or the **past** (history).
2. Gets frames from the media pipeline API (`:8003`): one from just before the
   question and one from about 1 s after it.
3. Sends the 2 frames to **Gemini** (or OpenAI) with strict rules: answer only
   from what is seen, never identify people, never say something is "safe", read
   money only when it is clearly visible, and say "I'm not sure" on weak evidence.
4. Returns a short answer in the user's language (English, Arabic or French) and
   saves it in the history.

## Main files (`app/`)

| File | Job |
| --- | --- |
| `assistant.py` | Picks latest / recent / history, waits for the frame after the question, builds the short answer |
| `vision_provider.py` | Calls Gemini or OpenAI with the safety prompt |
| `history_answer.py` | "Ask my history" answers (last 24 hours only) |
| `depth.py` | Turns the phone's depth reading into "about 1.5 meters" (centimeters under one meter) |
| `alerts.py` | Dark or frozen camera, no pictures, video not arriving, memory down |
| `safety.py` | SOS, user settings, "camera paused" |
| `live_voice.py` | Caregiver live talk (WebRTC signalling) |
| `voice.py` | Proxy to the local voice service (`:8001`) |
| `local_ocr.py` | Calls the local OCR service (`:8004`) |
| `summary.py`, `caregiver.py`, `history.py`, `status.py`, `streams.py` | Daily summary, phone battery, history pages, system status, stream sessions |
| `auth.py` | Login with a JWT cookie; same accounts for the phone and the dashboard |
| `memory_client.py` | Talks to the media pipeline API; never reads its database directly |

## Settings (`.env`)

`node scripts/configure-local.mjs` (from the repository root) creates this file
from `.env.example`. The values that matter most:

| Setting | Meaning |
| --- | --- |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Gemini key and model (`gemini-3.1-flash-lite`) |
| `MULTIMEDIA_API_URL` | Media pipeline API, `http://127.0.0.1:8003` |
| `MYSQL_*` | The shared MySQL (Docker, port 3307). If empty, the root `.env` is used |
| `JWT_SECRET` | Long random value that stays the same between restarts |
| `VOICE_SERVICE_URL`, `OCR_SERVICE_URL` | Local voice (`:8001`) and OCR (`:8004`) |
| `ASK_AFTER_SECONDS` | How long to wait for the frame after the question (default 1) |

Keep keys only in this file. Never put them in the dashboard: `VITE_` variables
end up in the browser, where anyone can read them.

## Run it alone

`npm start` at the repository root runs everything. To run only this service (the
Docker services and the media pipeline API must already be running), from the
repository root:

```powershell
py -3.13 -m venv services/ai-backend/.venv
.\services\ai-backend\.venv\Scripts\python.exe -m pip install -r services/ai-backend/requirements.txt
node scripts/with-env.mjs services/ai-backend .venv/Scripts/python.exe -m uvicorn app.main:app --host 0.0.0.0 --port 8002
```

`--host 0.0.0.0` lets the phone reach the backend over Wi-Fi.

## Tests

```powershell
node scripts/with-env.mjs services/ai-backend .venv/Scripts/python.exe -m pytest tests -q -p no:cacheprovider
```

Set `AETHER_MYSQL_INTEGRATION=1` to also run the tests that use the real
development database.
