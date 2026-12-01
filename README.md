# Aether: an AI visual assistant for blind and visually impaired people

Aether lets a blind or visually impaired person **ask questions about what is in
front of them, by voice, and hear the answer**. The phone streams its camera to a
laptop server. When the user asks "What's in front of me?" or "What does this sign
say?", Aether looks at the frames the camera really saw and answers aloud in a
short sentence. It also keeps a short visual memory, so the user can ask about
things they saw earlier ("Where did I see my keys?").

A web dashboard lets a caregiver watch the live camera, see the frame timeline and
the question history, get alerts, and talk to the user live.

This is a university Multimedia course project built by a team of three.

## What it can do

| Feature | How it works |
| --- | --- |
| **Describe the scene** | "What's in front of me?" The answer comes from 2 real frames: one just before the question and one about 1 s after it. |
| **Read text** | Signs, labels and screens, in English, Arabic and French. |
| **Find an object, money, colours** | Answers only what is clearly visible. Otherwise it says "I'm not sure". |
| **Distance and obstacles** | On Android phones with ARCore depth and iPhones with LiDAR, it says roughly how far the object ahead is, and reminds the user to keep using their cane. |
| **Ask my history** | "What did I ask earlier?", "Where did I see my keys?" It looks only at the last 24 hours. |
| **Read it again** | "Repeat" / "again" / "أعد" replays the last answer without calling the AI. |
| **Emergency SOS** | "Help me" / "SOS" / "ساعدني". After a 5 s cancel window, the dashboard gets a banner with sound and the phone calls the user's emergency contact. |
| **Talk to the user** | The caregiver presses *Start talking* on the dashboard and is heard live on the phone's speaker. |
| **Camera off / on by voice** | Pauses the stream. The dashboard shows "Camera paused by the user". |
| **Battery and connection warnings** | Spoken on the phone and shown on the dashboard. |
| **"Hey Aether" wake word** | On the phone, works without pressing anything. |
| **Dashboard alerts** | Dark or frozen camera, no pictures arriving, video not reaching the server, memory service down. |
| **Daily summary** | A card on the dashboard Overview. |

The app works in **English, Arabic (Lebanese) and French**, with right-to-left
layout for Arabic.

### Safety and privacy rules (built into the code)

- **No face recognition.** Faces are blurred in every saved frame. A frame whose
  blur fails is not saved at all.
- Bank cards, ID cards and long numbers are hidden in saved frames and saved text.
- The AI **never says something is "safe"**. On weak evidence it says "I'm not
  sure". Distance is a hint, never a replacement for a cane or a guide dog.
- Saved frames are meant to be deleted after **24 hours** (see
  [setup, retention](docs/SETUP.md#retention-before-testing-with-personal-data)).
- Recorded speech and generated audio stay in memory and are never saved.
- API keys stay on the laptop server. Nothing secret goes into the phone app or
  the dashboard.
- Test only with people who agreed to it.

More detail: [docs/safety-and-privacy.md](docs/safety-and-privacy.md).

## How it works

```text
 Phone (Expo app)                          Laptop
 ───────────────                           ──────────────────────────────────────────────
 camera ──WebRTC (WHIP)──────────────────► MediaMTX :8889 ──RTSP──► Multimedia API :8003
                                                 │                   picks sharp, new frames,
                                                 │                   blurs faces/cards, OCR,
                                                 │                   captions ──► MySQL + RustFS
 voice question                                  │
 (phone speech recognition)                      ▼
   ──"What's in front of me?"──► AI backend :8002 ── asks multimedia for recent frames
                                     │             ── sends 2 frames to Gemini vision
 phone speaks the answer  ◄──────────┘             ── short, grounded answer
 (local TTS from voice service :8001)

 Dashboard :5174 ── live video (WebRTC WHEP) + history, timeline, alerts, live talk
```

1. The phone sends live video to **MediaMTX**.
2. The **multimedia service** reads the stream, keeps the last 2 minutes in RAM,
   and saves one useful frame every 15 s (plus the frames used for answers).
   Saved frames are face-blurred, read for text (OCR) and described.
3. The phone listens to the question with **its own speech recognition**
   (Android and iPhone) and sends the text to the **AI backend**.
4. The backend picks the right frames (latest, recent or history), sends 2 of them
   to **Gemini** with strict safety rules, and returns a short answer.
5. The phone speaks the answer with the **local voice service** (Supertonic TTS
   running in Docker). If that is unavailable, it falls back to the phone's own voice.

The full design is in [docs/architecture.md](docs/architecture.md). The API
contracts are in [shared/contracts/](shared/contracts/).

## Team and folders

| Member | Folder | Responsible for |
| --- | --- | --- |
| M1 · Hassan | [`mobile/`](mobile/README.md) | Phone app (`mobile/native`), camera streaming (`mobile/streaming`), voice service (`mobile/voice-service`) |
| M2 · Mhmd | [`web/`](web/README.md) | Web dashboard (`web/dashboard`) and AI backend (`web/ai-backend`) |
| M3 · Ahmad | [`multimedia/`](multimedia/README.md) | Frame pipeline (OpenCV), OCR, captions, database, search API |

Other folders:

| Folder | What is in it |
| --- | --- |
| [`shared/`](shared/README.md) | API contracts (`api-v1.yaml`, `media-v1.yaml`) and sample data |
| [`docs/`](docs/) | Setup guide, architecture, decision log, test reports |
| [`tests/`](tests/README.md) | Cross-team and integration tests |
| `scripts/` | `start.mjs` (starts everything), `configure-local.mjs` (makes local secrets) |
| `docker-compose.yml` | MySQL, RustFS, local voice (speech) and local OCR |

## Tech stack

| Part | Built with |
| --- | --- |
| Phone app | React Native, Expo SDK 58 (development build), TypeScript, react-native-webrtc, native Kotlin/Swift modules for audio, depth and torch |
| Dashboard | React 19, Vite, plain CSS |
| AI backend | Python 3.13, FastAPI, Gemini (`gemini-3.1-flash-lite`); OpenAI can be used instead |
| Multimedia | Python, FastAPI, OpenCV, YuNet face blur, PaddleOCR |
| Voice | Supertonic TTS, faster-whisper (Docker) |
| Video | MediaMTX (WebRTC WHIP/WHEP, RTSP) |
| Storage | MySQL 8.4, RustFS (S3-compatible, private bucket `aether-frames`) |

## Set it up

These are the short steps for Windows 11. **The full guide, with every command
and a troubleshooting list, is [docs/SETUP.md](docs/SETUP.md).**

### 1. Install the tools

- Git, Node.js LTS (22 or newer), Python 3.13, FFmpeg
- Docker Desktop (with WSL2 and Linux containers)
- For building the Android app: Android Studio (SDK 37, NDK 27.1, platform tools)
  and Java 17

```powershell
winget install --id Git.Git --exact
winget install --id OpenJS.NodeJS.LTS --exact
winget install --id Python.Python.3.13 --exact
winget install --id Docker.DockerDesktop --exact
winget install --id Gyan.FFmpeg --exact
```

Leave about 15 GB of free disk space for the Docker images and AI models.

### 2. Get the code and make the private settings

```powershell
git clone https://github.com/ahmadshifo/Aether.git
cd Aether
node scripts/configure-local.mjs
```

`configure-local.mjs` creates the root `.env` with random passwords for MySQL,
RustFS and login, and copies each service's `.env.example` to `.env`. It never
overwrites files that already exist.

Then put your **Gemini API key** in both of these files (never commit them):

- `web/ai-backend/.env` → `GEMINI_API_KEY=...`
- `multimedia/api/.env` → `GEMINI_API_KEY=...`

Get a key from [Google AI Studio](https://aistudio.google.com/apikey). Use a paid
key for real users. The free tier has a small daily limit, and when it runs out
Aether answers "I've reached today's limit".

### 3. Install the dependencies

```powershell
py -3.13 -m venv web/ai-backend/.venv
.\web\ai-backend\.venv\Scripts\python.exe -m pip install -r web/ai-backend/requirements.txt
py -3.13 -m venv multimedia/api/.venv
.\multimedia\api\.venv\Scripts\python.exe -m pip install -r multimedia/api/requirements.txt
npm.cmd --prefix web/dashboard ci
npm.cmd --prefix mobile/native ci
```

Also download MediaMTX into `mobile/streaming/mediamtx-local/`. The exact command,
with its checksum, is in [SETUP.md, step 3](docs/SETUP.md#3-dependencies).

### 4. Start everything

Open Docker Desktop, then from the repository root:

```powershell
npm.cmd start
```

This starts the Docker services (MySQL, RustFS, voice, OCR) and every app
service. A service that is already running is left alone. The first start
downloads the speech and OCR models, so it can take a while.

| Port | Service |
| --- | --- |
| 3307 | MySQL 8.4 (Docker) |
| 9000 / 9001 | RustFS frame storage / its web console (Docker) |
| 8001 | Voice service: speech to text and text to speech (Docker) |
| 8004 | OCR service (Docker) |
| 8002 | AI backend, reachable from the phone |
| 8003 | Multimedia API |
| 8889 | MediaMTX WebRTC (8554 RTSP, 9997 admin API) |
| 5174 | Dashboard → open <http://localhost:5174> |
| 8083 | Expo Metro (phone app code) |

To stop: press `Ctrl+C` in the `npm start` window, then run `docker compose stop`.
After pulling changes to the voice or OCR service, run `npm.cmd start -- --build-services`.

### 5. Put the app on a phone

The phone needs a **development build** of the Aether app. Expo Go does not work,
because live video, audio and depth use native code.

**Android (from Windows):** turn on USB debugging, plug in the phone, then:

```powershell
cd mobile/native
$env:AETHER_LAN_HOST = 'any'
npx.cmd expo run:android --device --no-bundler
```

**iPhone:** run the GitHub Actions workflow *iPhone development IPA for
sideloading*, then install the IPA with Sideloadly. Step by step:
[SETUP.md, iPhone installation](docs/SETUP.md#iphone-installation-from-windows).

### 6. Connect the phone and test

1. Put the phone and the laptop on the **same Wi-Fi**. Find the laptop's IP with `ipconfig`.
2. Open Aether. On the development launcher, enter `http://LAPTOP_IP:8083`.
3. In Aether's **Connection** screen, set the server to `http://LAPTOP_IP:8002`
   and the media to `http://LAPTOP_IP:8889`, and allow private LAN.
4. Allow the camera, microphone, speech and local network permissions.
5. Create an account. The same account logs in to the dashboard.
6. Tap **Start**, then ask "What's in front of me?".

If the laptop's Wi-Fi changes, restart `npm start` and update the Connection screen.

## Run the tests

Test output goes to `%TEMP%`, never into the repository.

```powershell
node scripts/with-env.mjs web/ai-backend .venv/Scripts/python.exe -m pytest tests -q -p no:cacheprovider
```

```powershell
node scripts/with-env.mjs multimedia api/.venv/Scripts/python.exe -m pytest tests -q -p no:cacheprovider
```

```powershell
.\multimedia\api\.venv\Scripts\python.exe -m pytest tests -q -p no:cacheprovider
```

```powershell
npm.cmd --prefix mobile/native run typecheck; npm.cmd --prefix mobile/native test; npm.cmd --prefix mobile/native run test:ui
```

```powershell
npm.cmd --prefix web/dashboard run build
```

The heavier tests need a running database: set `RUN_MYSQL_TESTS=1` (multimedia)
or `AETHER_MYSQL_INTEGRATION=1` (backend). They use only a development database.
The rest of the test commands (voice, OCR benchmark, live call in a browser) are in
[SETUP.md, tests](docs/SETUP.md#tests-and-review).

## Common problems

| Problem | Fix |
| --- | --- |
| "Port … is already used outside this Compose stack" | Another MySQL or RustFS is running. Stop it yourself (its data is kept), or change `MYSQL_PORT` in `.env`. |
| Phone can't reach the server | Same Wi-Fi? Laptop IP changed? Allow Node, Python and MediaMTX on Windows Firewall for **private** networks. |
| "Local voice unavailable, using your phone's voice" | The voice container is still loading its models, or is busy. Check `docker compose logs --tail 30 voice-tts`. |
| Answer says "I've reached today's limit" | The free Gemini quota is used up. Use a paid key, or wait for the next day. |
| Android build fails with a long-path / `ninja` error | Install CMake 3.31.6 in Android Studio's SDK Manager (it brings a newer ninja), then add `cmake.dir=C\:/Users/<you>/AppData/Local/Android/Sdk/cmake/3.31.6` to `mobile/native/android/local.properties`. |
| Live voice or the camera don't work after an update | Native code changed. Build and install the app again; a reload from Metro is not enough. |

More cases: [SETUP.md, troubleshooting](docs/SETUP.md#troubleshooting).

## Team rules

- APIs use `/api/v1`, JSON `snake_case`, UTF-8, UUIDs and UTC ISO 8601 times.
  The contracts in `shared/contracts/` are the source of truth; change them only
  after the affected teammates agree.
- Never read another member's database or import their Python code; use their API.
- A change in `multimedia/` needs Ahmad's approval, and one in `mobile/` needs
  Hassan's. Every cross-team change is written in [docs/decision-log.md](docs/decision-log.md).
- Never commit `.env` files or `mobile/frontend/package-lock.json`.

## More documents

- [docs/SETUP.md](docs/SETUP.md): full setup, phone builds, data migration, ngrok, tests
- [docs/architecture.md](docs/architecture.md): how the services fit together
- [docs/safety-and-privacy.md](docs/safety-and-privacy.md): privacy and safety rules
- [docs/integration-checklist.md](docs/integration-checklist.md): what each service must provide
- [docs/decision-log.md](docs/decision-log.md): decisions and cross-team changes
- [docs/OCR-AND-LIVE-VOICE-VALIDATION.md](docs/OCR-AND-LIVE-VOICE-VALIDATION.md) and
  [docs/CAMERA-VOICE-RELIABILITY.md](docs/CAMERA-VOICE-RELIABILITY.md): test reports
