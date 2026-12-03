<h1 align="center">Aether</h1>

<p align="center">
  <b>An AI visual assistant for blind and visually impaired people.</b><br>
  Ask about what is in front of you, by voice, and hear a short answer grounded in what the camera really saw.
</p>

<p align="center">
  <img alt="React Native" src="https://img.shields.io/badge/React_Native-Expo_58-202020?logo=react">
  <img alt="React" src="https://img.shields.io/badge/React-19-202020?logo=react">
  <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-Python_3.13-202020?logo=fastapi">
  <img alt="OpenCV" src="https://img.shields.io/badge/OpenCV-frames-202020?logo=opencv">
  <img alt="Gemini" src="https://img.shields.io/badge/Gemini-vision-202020?logo=googlegemini">
  <img alt="WebRTC" src="https://img.shields.io/badge/WebRTC-MediaMTX-202020?logo=webrtc">
  <img alt="MySQL" src="https://img.shields.io/badge/MySQL-8.4-202020?logo=mysql">
  <img alt="Languages" src="https://img.shields.io/badge/EN_·_AR_·_FR-202020">
</p>

<p align="center">
  <img src="docs/images/phone-home.png" alt="The Aether phone app home screen" height="420">
  &nbsp;
  <img src="docs/images/dashboard-overview.png" alt="The caregiver dashboard overview" height="420">
</p>

The phone streams its camera to a server. When the user asks *"What's in front of
me?"* or *"What does this sign say?"*, Aether looks at the frames the camera really
saw and answers aloud in one or two sentences. It keeps a short visual memory, so
the user can also ask about the past (*"Where did I see my keys?"*). A web dashboard
lets a caregiver watch the live camera, browse what was seen, read the question
history, get alerts and talk to the user live.

Built by a team of three as a university Multimedia course project.

## Features

| | Feature | How it works |
| --- | --- | --- |
| 👁️ | **Describe the scene** | The answer comes from 2 real frames: one just before the question and one about 1 s after it |
| 🔤 | **Read text** | Signs, labels and screens, in English, Arabic and French |
| 🔎 | **Find things, money, colours** | Answers only what is clearly visible; otherwise it says "I'm not sure" |
| 📏 | **Distance and obstacles** | Uses ARCore depth (Android) or LiDAR (iPhone) to warn "something ahead, about 1 m away" |
| 🕘 | **Ask my history** | "What did I ask earlier?", "Where did I see my keys?", from the last 24 hours |
| 🆘 | **Emergency SOS** | "Help me" / "ساعدني": after a 5 s cancel window, the dashboard alarms and the phone calls the emergency contact |
| 🎙️ | **Talk to the user** | The caregiver presses *Start talking* and is heard live on the phone |
| 🗣️ | **Hands-free** | "Hey Aether" wake word, "repeat", "camera off", "speak slower", spoken battery and connection warnings |
| 🚨 | **Dashboard alerts** | Dark or frozen camera, no pictures, video not arriving, a service down |
| 🌍 | **Three languages** | English, Arabic (Lebanese, right to left) and French, in the app and in the answers |

<p align="center">
  <img src="docs/images/visual-memory.png" alt="Visual memory: saved frames with captions and detected objects" width="49%">
  <img src="docs/images/ai-history.png" alt="AI history: questions and spoken answers in three languages" width="49%">
</p>

## Privacy and safety, built into the code

- **No face recognition.** Faces are blurred in every saved frame (YuNet); a frame
  whose blur fails is never saved. Bank cards, ID cards and long numbers are hidden too.
- **Never "safe".** The AI never tells the user something is safe, says "I'm not
  sure" on weak evidence, and reminds them that distance is only a hint next to a cane.
- **Short memory.** Saved frames expire after 24 hours and a cleanup worker deletes
  them (`python -m database.retention` in the media pipeline). Speech audio stays in
  memory and is never stored.
- **Keys stay on the server.** Nothing secret is shipped in the phone app or the dashboard.

<p align="center"><img src="docs/images/face-blur.png" alt="A saved frame with the face blurred" width="420"></p>

## How it works

```mermaid
flowchart LR
    subgraph Phone["📱 Phone app (Expo)"]
        CAM[Camera]
        MIC[Voice question]
        SPK[Spoken answer]
    end

    subgraph Server["💻 Server"]
        MTX[MediaMTX<br/>WebRTC · RTSP]
        PIPE[Media pipeline<br/>OpenCV · face blur · OCR · captions]
        AI[AI backend<br/>FastAPI · Gemini vision]
        VOICE[Voice service<br/>TTS · STT]
        DB[(MySQL + RustFS)]
    end

    DASH[🖥️ Caregiver dashboard<br/>React]

    CAM -- WHIP --> MTX -- RTSP --> PIPE --> DB
    MIC -- "POST /api/v1/ask" --> AI
    AI -- recent frames --> PIPE
    AI -- 2 frames + rules --> GEM[Gemini]
    AI -- answer --> VOICE --> SPK
    MTX -- WHEP --> DASH
    AI -- history · alerts · SOS --> DASH
```

1. The phone sends live video to **MediaMTX** over WebRTC.
2. The **media pipeline** reads the stream, keeps the last 2 minutes in memory, and
   saves only sharp, new, informative frames (one every 15 s plus the frames used
   for answers). Each saved frame is face-blurred, read for text and described.
3. The phone turns the spoken question into text and sends it to the **AI backend**.
4. The backend picks the right frames (latest, recent or from history), sends 2 of
   them to **Gemini** with strict safety rules, and returns a short answer.
5. The phone speaks the answer with the **local voice service**, or its own voice
   as a fallback.

## Repository layout

```text
Aether/
├── apps/
│   ├── mobile/            Phone app: React Native + Expo, native Kotlin/Swift modules
│   └── dashboard/         Caregiver website: React 19 + Vite
├── services/
│   ├── ai-backend/        Question answering, history, auth, alerts, SOS (FastAPI)
│   ├── media-pipeline/    Frame selection, face blur, OCR, captions, search API (FastAPI + OpenCV)
│   └── voice/             Local text to speech and speech to text (Docker)
├── infra/
│   └── mediamtx/          Live video server configuration
├── contracts/             Shared API contracts (OpenAPI) and test fixtures
├── tests/                 Cross-service and integration tests
├── scripts/               One-command start, local setup, database tools
├── docs/images/           Screenshots used in this README
└── docker-compose.yml     MySQL, RustFS, voice and OCR containers
```

Each app and service has its own README with details:
[mobile](apps/mobile/README.md) ·
[dashboard](apps/dashboard/README.md) ·
[AI backend](services/ai-backend/README.md) ·
[media pipeline](services/media-pipeline/README.md) ·
[voice](services/voice/README.md) ·
[MediaMTX](infra/mediamtx/README.md) ·
[contracts](contracts/README.md) ·
[tests](tests/README.md)

## Tech stack

| Part | Built with |
| --- | --- |
| Phone app | React Native, Expo SDK 58 (development build), TypeScript, react-native-webrtc, native Kotlin/Swift modules for audio, depth and torch |
| Dashboard | React 19, Vite, plain CSS |
| AI backend | Python 3.13, FastAPI, Gemini vision (`gemini-3.1-flash-lite`), JWT cookie auth |
| Media pipeline | Python, FastAPI, OpenCV, YuNet face blur, PaddleOCR, Gemini captions |
| Voice | Supertonic TTS, faster-whisper (Docker) |
| Video | MediaMTX (WebRTC WHIP/WHEP, RTSP) |
| Storage | MySQL 8.4, RustFS (S3-compatible, private bucket) |

## Team

| Member | Built |
| --- | --- |
| **Hassan** | Phone app (`apps/mobile`), live video streaming (`infra/mediamtx`), voice service (`services/voice`) |
| **Mhmd** | Caregiver dashboard (`apps/dashboard`) and AI backend (`services/ai-backend`) |
| **Ahmad** | Media pipeline: frame selection, OCR, captions, database and search (`services/media-pipeline`) |

## Getting started

These steps are for Windows 11.

### 1. Install the tools

Git, Node.js LTS (22+), Python 3.13, FFmpeg and Docker Desktop (WSL2). To build
the Android app you also need Android Studio (SDK 37, NDK 27.1) and Java 17.

```powershell
winget install --id Git.Git --exact
winget install --id OpenJS.NodeJS.LTS --exact
winget install --id Python.Python.3.13 --exact
winget install --id Docker.DockerDesktop --exact
winget install --id Gyan.FFmpeg --exact
```

Leave about 15 GB of free disk space for the Docker images and AI models.

### 2. Get the code and create the private settings

```powershell
git clone https://github.com/ahmadshifo/Aether.git
cd Aether
node scripts/configure-local.mjs
```

This creates the root `.env` with random passwords, and copies each service's
`.env.example` to `.env`. It never overwrites a file that already exists. Then put
your [Gemini API key](https://aistudio.google.com/apikey) in
`services/ai-backend/.env` and `services/media-pipeline/api/.env`
(`GEMINI_API_KEY=...`). Never commit these files.

### 3. Install the dependencies

```powershell
py -3.13 -m venv services/ai-backend/.venv
.\services\ai-backend\.venv\Scripts\python.exe -m pip install -r services/ai-backend/requirements.txt
py -3.13 -m venv services/media-pipeline/api/.venv
.\services\media-pipeline\api\.venv\Scripts\python.exe -m pip install -r services/media-pipeline/api/requirements.txt
npm.cmd --prefix apps/dashboard ci
npm.cmd --prefix apps/mobile ci
```

Then download MediaMTX into `infra/mediamtx/mediamtx-local/` (checksum checked):

```powershell
if (-not (Test-Path infra/mediamtx/mediamtx-local/mediamtx.exe)) {
  $archive = Join-Path $env:TEMP 'aether-mediamtx-1.21.3.zip'
  Invoke-WebRequest -UseBasicParsing 'https://github.com/bluenviron/mediamtx/releases/download/v1.21.3/mediamtx_v1.21.3_windows_amd64.zip' -OutFile $archive
  if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne 'b2f5246b07cb72961df03b8d5e8cad43dc657bcf3f49a87bb031bdf22721af74') { throw 'MediaMTX checksum mismatch' }
  Expand-Archive -LiteralPath $archive -DestinationPath infra/mediamtx/mediamtx-local
}
```

### 4. Start everything

Open Docker Desktop, then from the repository root:

```powershell
npm.cmd start
```

This starts the Docker services and every app service; one that is already running
is left alone. The first start downloads the speech and OCR models.

| Port | Service |
| --- | --- |
| 5174 | Dashboard → <http://localhost:5174> |
| 8002 | AI backend (reachable from the phone) |
| 8003 | Media pipeline API |
| 8001 / 8004 | Voice and OCR (Docker) |
| 8889 | MediaMTX WebRTC (8554 RTSP, 9997 admin API) |
| 3307 | MySQL 8.4 (Docker) |
| 9000 / 9001 | RustFS frame storage / web console (Docker) |
| 8083 | Expo Metro (phone app code) |

To stop: `Ctrl+C` in the `npm start` window, then `docker compose stop`. After
pulling changes to the voice or OCR service, run `npm.cmd start -- --build-services`.

### 5. Put the app on a phone

The phone needs a **development build** (Expo Go does not work, because live video,
audio and depth use native code).

- **Android:** turn on USB debugging, plug in the phone, then:

  ```powershell
  cd apps/mobile
  $env:AETHER_LAN_HOST = 'any'
  npx.cmd expo run:android --device --no-bundler
  ```

- **iPhone:** run the GitHub Actions workflow *iPhone development IPA for
  sideloading*, then install the IPA with Sideloadly.

### 6. Connect and try it

1. Put the phone and the laptop on the **same Wi-Fi** (`ipconfig` shows the laptop's IP).
2. In the development launcher, open `http://LAPTOP_IP:8083`.
3. In Aether's **Connection** screen, set the server to `http://LAPTOP_IP:8002` and
   the media to `http://LAPTOP_IP:8889`, and allow private LAN.
4. Allow camera, microphone, speech and local network, then create an account
   (the same account logs in to the dashboard).
5. Tap **Start** and ask *"What's in front of me?"*.

## Tests

Test output goes to `%TEMP%`, never into the repository.

```powershell
node scripts/with-env.mjs services/ai-backend .venv/Scripts/python.exe -m pytest tests -q -p no:cacheprovider
```

```powershell
node scripts/with-env.mjs services/media-pipeline api/.venv/Scripts/python.exe -m pytest tests -q -p no:cacheprovider
```

```powershell
npm.cmd --prefix apps/mobile run typecheck; npm.cmd --prefix apps/mobile test; npm.cmd --prefix apps/mobile run test:ui
```

```powershell
npm.cmd --prefix apps/dashboard run build
```

The heavier tests need the development database: set `RUN_MYSQL_TESTS=1` (media
pipeline) or `AETHER_MYSQL_INTEGRATION=1` (AI backend). Cross-service tests are in
[`tests/`](tests/README.md).

## Common problems

| Problem | Fix |
| --- | --- |
| "Port … is already used outside this Compose stack" | Another MySQL or RustFS is running. Stop it (its data is kept) or change `MYSQL_PORT` in `.env`. |
| The phone can't reach the server | Same Wi-Fi? Did the laptop's IP change? Allow Node, Python and MediaMTX in Windows Firewall for **private** networks. |
| "Local voice unavailable, using your phone's voice" | The voice container is still loading or busy: `docker compose logs --tail 30 voice-tts`. |
| "I've reached today's limit" | The Gemini quota is used up. Use a paid key or wait. |
| Android build fails with a long-path / `ninja` error | Install CMake 3.31.6 in Android Studio, then add `cmake.dir=C\:/Users/<you>/AppData/Local/Android/Sdk/cmake/3.31.6` to `apps/mobile/android/local.properties`. |
| Live voice or the camera stop working after an update | Native code changed: build and install the app again (a reload from Metro is not enough). |

## Working together

- APIs use `/api/v1`, JSON `snake_case`, UTF-8, UUIDs and UTC ISO 8601 times. The
  [contracts](contracts/) are the source of truth; change them only when the
  affected teammates agree.
- Services talk through each other's APIs, never another service's database or Python code.
- Changes in another member's folder need their approval.
- Never commit `.env` files or keys.
