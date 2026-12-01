# Web: dashboard and AI backend (M2 · Mhmd)

This folder holds the two parts of Aether that run on the laptop for the web side:

| Part | Folder | Port | What it does |
| --- | --- | --- | --- |
| **AI backend** | [`ai-backend/`](ai-backend/) | 8002 | Answers the user's questions from real camera frames, keeps the Q&A history, logins, alerts, SOS, live talk |
| **Dashboard** | [`dashboard/`](dashboard/) | 5174 | The caregiver's website: live camera, frame timeline, Q&A history, status and alerts |

## AI backend (`ai-backend/`, FastAPI)

When the phone sends a question to `POST /api/v1/ask`, the backend:

1. Decides what kind of question it is: about **now** (latest frame), the **last
   few seconds** (recent frames) or the **past** (history).
2. Gets frames from the multimedia API (`:8003`): one from just before the
   question and one from about 1 s after it.
3. Sends the 2 frames to **Gemini** (or OpenAI) with strict rules: answer only
   from what is seen, never identify people, never say something is "safe", read
   money only when it is clearly visible, and say "I'm not sure" on weak evidence.
4. Returns a short answer in the user's language (English, Arabic or French) and
   saves it in the history.

Main files in `ai-backend/app/`:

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
| `memory_client.py` | Talks to the multimedia API; never reads its database directly |

### Settings (`ai-backend/.env`)

`node scripts/configure-local.mjs` (from the repository root) creates this file
from `.env.example`. The values that matter most:

| Setting | Meaning |
| --- | --- |
| `AI_PROVIDER` | `gemini` (default) or `openai` |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Gemini key and model (`gemini-3.1-flash-lite`) |
| `OPENAI_API_KEY`, `OPENAI_VISION_MODEL` | Only when `AI_PROVIDER=openai` |
| `MULTIMEDIA_API_URL` | Multimedia API, `http://127.0.0.1:8003` |
| `MYSQL_*` | The shared MySQL (Docker, port 3307). If empty, the root `.env` is used |
| `JWT_SECRET` | Long random value that stays the same between restarts |
| `VOICE_SERVICE_URL`, `OCR_SERVICE_URL` | Local voice (`:8001`) and OCR (`:8004`) |
| `ASK_AFTER_SECONDS` | How long to wait for the frame after the question (default 1) |

Keep keys only in this file. Never put them in the dashboard: `VITE_` variables
end up in the browser, where anyone can read them.

## Dashboard (`dashboard/`, React 19 + Vite)

Pages: **Login**, **Overview** (status, daily summary, alerts), **Live camera**
(WebRTC from MediaMTX, plus *Start talking* to speak to the user), **Visual
memory** (frame timeline), **AI history** (questions and answers, Arabic shown
right to left), **System status** and **Profile**.

The look follows the "Mono" style: off-white background, dark ink, Inter text,
JetBrains Mono labels, bordered cards and a dark bottom dock.

The Vite dev server forwards the `/api/v1/...` calls to the AI backend (8002) or
the multimedia API (8003), and `/v3` to MediaMTX, so the browser only talks to
`http://localhost:5174`.

## Run it

The easy way is from the repository root, which starts everything (see the
[main README](../README.md#set-it-up)):

```powershell
npm.cmd start
```

To run only these two parts (the Docker services and the multimedia API must
already be running), from the repository root:

```powershell
py -3.13 -m venv web/ai-backend/.venv
.\web\ai-backend\.venv\Scripts\python.exe -m pip install -r web/ai-backend/requirements.txt
node scripts/with-env.mjs web/ai-backend .venv/Scripts/python.exe -m uvicorn app.main:app --host 0.0.0.0 --port 8002
```

```powershell
npm.cmd --prefix web/dashboard ci
npm.cmd --prefix web/dashboard run dev
```

`--host 0.0.0.0` lets the phone reach the backend over Wi-Fi. Open the dashboard
at <http://localhost:5174> and log in with the same account as the phone.

## Tests

```powershell
node scripts/with-env.mjs web/ai-backend .venv/Scripts/python.exe -m pytest tests -q -p no:cacheprovider
```

```powershell
npm.cmd --prefix web/dashboard run build
```

Set `AETHER_MYSQL_INTEGRATION=1` to also run the tests that use the real
development database.
