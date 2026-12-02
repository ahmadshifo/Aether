<!-- All members: tracks approved interface changes so an individual teammate never silently breaks compatibility. -->
# Architecture Decision Log

## 2026-11-29 - Spoken language detection and complete iPhone playback

- Native microphone requests use `lang=auto`. Faster-whisper chooses among en/ar/fr
  from language probabilities and transcribes in that language, without translation.
  Explicit language requests retain their behavior. Response `lang` reports the
  spoken language; interface and answer language remain the user's selection.
- Keep multilingual small locally and increase beam size to 5. The current
  Supertonic model produced complete English, French and Arabic paragraph samples,
  including their final sentence, in the in-memory round-trip check. This is not
  proof of perfect pronunciation or general recognition accuracy.
- iOS playback uses AVAudioPlayer's completion delegate instead of treating
  `isPlaying == false` as completion. Interruptions pause/resume only when the
  system permits. One full-duplex engine survives microphone start/stop during
  playback, avoiding audio-route changes after the first words. Cancellation and
  backgrounding still release resources. Install a new iPhone development build.
- Device recognition fallback still uses the selected interface language; cross-
  language recognition requires the local server. Audio remains in RAM only.
- Sources: [faster-whisper](https://github.com/SYSTRAN/faster-whisper),
  [Apple playback completion](https://developer.apple.com/documentation/avfaudio/avaudioplayerdelegate/audioplayerdidfinishplaying(_:successfully:)).
- Mobile changes require Hassan's review before merge. No multimedia changes.

## 2026-11-28 - Proposed local OCR and live caregiver voice

- PaddleOCR 3.7.0 and PaddlePaddle 3.3.1 use explicit PP-OCRv5 mobile detection
  with English, Latin and Arabic recognizers. A low-scoring line makes the result
  unclear; there is no generative completion. OCRResult keeps its existing fields
  with additive status/confidence in contract 1.2.0. Gemini handles other vision.
- Transport choice: reuse browser and react-native-webrtc peer connections for direct encrypted audio.
  Reuse the authenticated backend for one-use WebSocket signaling tickets; it never receives audio.
  This avoids public unauthenticated MediaMTX audio paths; LAN works without an extra relay.
- The existing authorization boundary is the same signed-in Aether account on
  dashboard and phone. No separate caregiver role/invitation system exists.
  A different account cannot start/join/end calls. Run one backend worker.
- Typed notes UI/endpoints/phone polling are retired. Historical DB rows remain.
  The new caregiver_calls table stores account/name/session/start/end/reason only.
  Ended call metadata expires after 24 hours on an hourly sweep; no audio or SDP is stored.
- Chime and translated caregiver announcement precede playback. Phone users end
  via the End live voice button or a voice command. Normal speech during a call
  is ignored by the assistant; SOS and camera controls remain. New native builds
  are required. Disconnect releases resources; the caregiver restarts deliberately.
- TURN and cross-network ICE are not configured. Localhost/HTTPS is required for
  browser mic access. HTTP ngrok does not relay WebRTC UDP audio or camera video.
- Review multimedia changes with ahmadshifo and mobile changes with Hassan before merge.
- Sources: [PaddleOCR installation](https://github.com/PaddlePaddle/PaddleOCR/blob/main/docs/version3.x/installation.en.md),
  [multilingual models](https://github.com/PaddlePaddle/PaddleOCR/blob/main/docs/version3.x/algorithm/PP-OCRv5/PP-OCRv5_multi_languages.en.md).

## 2026-11-27 - Proposed Docker storage and local multilingual voice

- Branch `feat/local-docker-voice`; no merge to main until owner/device review.
- MySQL 8.4 on loopback 3307 and official `rustfs/rustfs:1.0.7` on loopback 9000
  use named volumes. Private bucket initialization refuses existing bucket policies.
  Credentials stay in root .env; old native data is preserved and migration is manual.
- Replace cloud speech with pinned Supertonic 1.3.1 (Supertonic 3 weights) and
  faster-whisper 1.2.1, multilingual small/int8 CPU. The small model favors Arabic
  accuracy over tiny/base latency. Separate workers permit recognition during TTS.
- Add `/api/v1/voice/tts`, `/stt`, `/health`; use snake_case, en/ar/fr and standard
  errors. `/synthesize` stays as a deprecated dashboard alias, now MIME-correct WAV.
  The old `/transcribe` placeholder was never implemented; new clients use `/stt`.
- Audio stays in RAM on phone and server. Only model weights persist. Native
  AetherAudio requires fresh iOS/Android builds. Active sessions prefer local voice;
  missing/unreachable/busy services show device fallback. Wake and pre-login safety
  speech remain on-device. Existing command/haptic controller behavior is retained.
- Supertonic upstream is archived; code is MIT, weights OpenRAIL-M. Team review
  must assess the pinned dependency and license before distribution.
- Gemini vision is unchanged. `multimedia/` edits need ahmadshifo's approval and
  `mobile/` edits need Hassan's. Neither approval is implied by this branch.
- Sources: [RustFS Docker](https://docs.rustfs.com/en/installation/container/docker),
  [Supertonic Python](https://github.com/supertone-oss-archive/supertonic-py),
  [faster-whisper](https://github.com/SYSTRAN/faster-whisper).

## v1.0 - 2026-10-27

- Three independent owners: Mobile (1), Web and AI (2), Multimedia (3).
- Communication uses documented REST JSON contracts and MediaMTX stream paths.
- Public language codes are `en` and `ar`.
- Provider keys remain server-side, models are pretrained, and no model training is required.
- Working integrations must preserve UUIDs, UTC time and the specified response fields.

## Future changes

Record the date, owner, affected services, reason, and approved new contract version here before changing shared interfaces.

## 2026-11-07 - Multimedia frame storage (Member 3 area, proposed by Member 2)

- Database: MySQL Community 8.4 (SQLAlchemy/PyMySQL, embeddings as JSON) replaces the
  v1.0 PostgreSQL/pgvector plan for the multimedia service.
- Frame JPEGs: new optional RustFS (S3-compatible) object storage, selected with
  `FRAME_STORAGE_BACKEND=s3`; local disk (`stored_frames/`) stays the default.
- No schema change: `frames.image_path` stays `<session_id>/<frame_id>.jpg` and is the
  object key. Bucket `aether-frames` is private; APIs must still serve images through
  authorized endpoints, never raw storage paths.
- Affected services: multimedia (:8003) only. Public REST contracts are unchanged.
- Needs ahmadshifo (Member 3) approval before the S3 backend becomes the team default.

## 2026-11-08 - Save only answer frames; blur faces (Member 3 area, proposed by Member 2)

- Live frames stay in the multimedia server's RAM for 2 minutes and are not analyzed or stored.
- New endpoint `POST /api/v1/frames/keep` `{session_id, frame_ids}` -> 202 `{accepted, missing}`:
  Member 2 calls it with the answer's `evidence_frame_ids`; only those frames are analyzed
  (OCR, caption, embedding) and saved to MySQL/RustFS.
- `latest`/`recent` search return live (unanalyzed, empty caption/ocr_text/objects) frames;
  `history` returns saved answer frames. Response fields are unchanged.
- Faces are blurred with OpenCV YuNet (detection only) before frames are kept, sent to AI or saved.
- Affected: multimedia (:8003), Member 2's ai-backend (must call /frames/keep). Needs ahmadshifo's approval.

## 2026-11-08 - Question history endpoint (Member 2)

- `GET /api/v1/questions` is live in the AI backend (MySQL table `questions`, 24 h).
  `session_id` is optional (without it: the signed-in account's whole history).
- Each record adds `session_id`, `uncertain`, `evidence_frame_ids` and `demo` to `QuestionRecord`;
  the response adds `"demo": true|false`. Until real answers exist, the account gets demo records.
- Dashboard AI history and the phone's History screen read this endpoint.
- Also: `DELETE /api/v1/questions` (optional `session_id`) -> `{deleted}`, and `GET /api/v1/status`
  checks MediaMTX, multimedia `/health` and the OpenAI key live (`session_id` optional; adds
  `details` and `live_session`). Overview, System status, Live camera and Profile use them.

## 2026-11-08 - /api/v1/ask without a vision model yet (Member 2)

- `POST /api/v1/ask` follows the contract. It picks latest/recent/history from the question words
  (EN/AR), falls back to the last 2 minutes, saves question + answer + evidence to history, then calls
  multimedia `POST /api/v1/frames/keep` so the evidence images are stored.
- Until the OpenAI vision step is added, the answer is an honest placeholder ("I saved what your camera
  saw, but I can't describe it yet") with `uncertain: true`. Same `question_id` again returns the saved
  answer. A session owned by another account is refused (403).
- Member 1: the phone still makes its own demo answer; it must call `/api/v1/ask` instead.

## 2026-11-08 - Merged multimedia (Member 3's API as the base) with Member 2's additions

- Kept from Member 3: search/frames/image API with login + session ownership, Task 13 pipeline,
  Task 14 live runner, 24-hour retention worker, tests and docs.
- Added: automatic start per phone stream, YuNet face blur, 2-minute RAM memory merged into
  latest/recent search, one saved frame every LIVE_SAVE_EVERY_SECONDS plus answer frames via
  POST /api/v1/frames/keep, optional RustFS storage, "no-AI" services when keys are missing.
- AI backend `/ask` forwards the user's login cookie to the multimedia API. npm start runs api.main:app.

## 2026-11-13 - Live camera alerts on the dashboard (Member 2)

- New multimedia endpoint `GET /api/v1/live/state?session_id=` (login + session ownership, read-only):
  `{session_id, live_memory, last_frame_at, dark_since, frozen_since}` from the 2-minute RAM memory.
  Nothing is stored; no frame bytes are returned.
- New AI backend endpoint `GET /api/v1/alerts`: the signed-in account's live problems, worked out per
  request: camera dark or frozen for 10 s, no pictures arriving, video not reaching MediaMTX, memory
  service down. Nothing while the user said "camera off". SOS alerts stay on `GET /api/v1/sos`.
- The dashboard shows them as an amber banner on every page and a list on System status.
- Affected: multimedia (:8003, one read-only route), AI backend, dashboard. Needs ahmadshifo's approval.

## 2026-11-15 - Card blur in saved frames (Member 2)

- `multimedia/processing/card_redact.py` blurs card-shaped rectangles (ISO ID-1, about 1.59 : 1: bank cards,
  ID cards, driving licences) in every frame before `save_frame` stores it, via a repository wrapper set up in
  `build_live`. Plain OpenCV edge and shape checks, no AI, no keys. Fail-safe like face blur: a frame whose
  redaction fails is not saved. `MULTIMEDIA_CARD_BLUR=off` turns it off.
- Live frames in RAM and the pictures sent to the answer AI are not card-blurred, so reading a sign still works.
- Not covered without OCR: ID numbers and addresses on letters or forms. Other card-shaped things (a screen seen
  straight on, a postcard) may be blurred too, in the saved copy only.
- Affected: multimedia (save path only, no API change). Needs ahmadshifo's approval.

## 2026-11-18 - Gemini captions for saved frames, OCR switch (Member 2)

- Without an OpenAI key, saved frames get their caption and object labels from Gemini
  (`multimedia/processing/gemini_vision.py`, same instructions and `VisionResult` as the OpenAI vision service,
  same free `GEMINI_API_KEY` as the AI backend). At most one request per `GEMINI_CAPTION_MIN_SECONDS` (default 60),
  because the free daily quota is shared with answers. A skipped or failed caption leaves it empty; the frame is
  still saved.
- Search vectors stay off: the `frames` table only accepts OpenAI's `text-embedding-3-small`. Frames without a
  vector are now saved instead of failing the pipeline. A free embedding model needs a schema change (Member 3).
- Historical OCR quota problems led to the `MULTIMEDIA_OCR=off` switch. This was superseded by the local PaddleOCR integration on 2026-11-28; no OCR key is needed.
- Affected: multimedia only, no API or database change. Needs ahmadshifo's approval.

## 2026-11-19 - Where am I, Ask my history (Member 2)

- "Where am I?" (also "which street is this", "وين أنا", "où suis-je") is a phone command, answered on the
  phone: a fresh GPS fix turned into street, place name and area (`mobile/native/src/platform/whereAmI.ts`,
  `placeAnswer` in `src/voice/basics.ts`). Nothing is saved or sent to Aether. It asks for location permission
  when needed and is separate from the "Save area in History" setting. Needs a new phone build (the location
  permission text changed). Affects Member 1's app: needs Hassan's approval.
- "Ask my history": a question about the past ("what did I ask earlier?", "where did I see my keys?",
  "شو سألت اليوم", "qu'est-ce que j'ai demandé tout à l'heure") is answered from the account's last 24 hours:
  its questions and answers plus the captions, objects and read text of saved frames (Member 3's existing
  `GET /api/v1/frames` timeline). Gemini gets this as text only and must answer only from it; the frames it
  names become the answer's evidence (`web/ai-backend/app/history_answer.py`). No API or database change.

## 2026-11-30 - Android microphone start fix and faster camera start (Member 2)

- On the Galaxy A53 the local voice never heard a question: `AetherAudio.startCapture` was rejected with
  "Unknown type: class kotlin.concurrent.ThreadsKt$thread$thread$1". The Kotlin function returned the
  microphone Thread object, which Expo cannot send back to JavaScript. It now returns nothing (`Unit`); the
  recording itself is unchanged (`mobile/native/modules/aether-audio/android/.../AetherAudioModule.kt`).
- The Android microphone now records with `VOICE_RECOGNITION` instead of `VOICE_COMMUNICATION`. On the A53,
  outside a phone call, `VOICE_COMMUNICATION` peaked around 0.002 RMS while speech detection starts at 0.015,
  so questions were never detected. The acoustic echo canceller is still attached.
- Speech detection (`mobile/native/src/voice/pcm.ts`) now adapts to the room: it learns the background level
  and counts sound 3x above it as speech, between 0.004 and the old fixed 0.015. Quiet microphones (A53
  speech about 0.006-0.0075) are heard; loud ones behave as before. Covered by `tests/pcm.test.mjs`.
- The local voice service (`mobile/voice-service/app/speech_provider.py`) now lets a second request wait up
  to `VOICE_WAIT_SECONDS` (20) instead of answering 429 at once; that 429 made the phone switch to its own
  voice ("Local voice is unavailable").
- Listening for questions now uses the phone's own speech recognition on iPhone and Android
  (`expo-speech-recognition`), chosen by Mhmd for speed and reliability; speaking still uses the local voice
  model. Local capture + local speech-to-text remain only for talking over an answer (barge-in), where system
  dictation could stop playback. Privacy note: the phone's recognizer may send audio to Apple/Google unless
  offline language packs are installed; nothing is stored by Aether (`mobile/native/src/voice/localVoice.ts`).
- Camera start on Android was slow because the ARCore camera asked Play Services whether ARCore is
  supported (up to 2.5 s) on every start, then waited up to 5 s for a first frame before falling back.
  The ARCore check now runs once when the app starts and the answer is reused; a missing first frame
  falls back to the ordinary camera after 2 s. The 5 s frozen-camera check is unchanged and obstacle
  warnings stay on by default (`modules/aether-depth/android/.../AetherDepthModule.kt`, `ArDepthCapturer.java`).
- Needs a new Android build. iOS is not affected. No API or database change.
- Affects Member 1's app: needs Hassan's approval.

## 2026-11-30 - Caregiver call fails before joining on Android (Member 2)

- The phone ended every caregiver call after about 11 s with "Live voice unavailable", before `/join`.
  Cause: the 0.2 s call chime (6,400 bytes) was shorter than Android's streaming buffer (at least 8,192
  bytes); a streamed AudioTrack only starts once its buffer is full, so the chime never played, its 8.2 s
  playback timeout threw, and that error aborted the call.
- `liveChime()` now plays 0.2 s of tone plus 0.4 s of silence and never lets a chime failure cancel the call
  (`mobile/native/src/voice/liveVoice.ts`, test `tests/liveChime.native.test.tsx`). The Android player also
  pads any sound shorter than its buffer with silence (`AetherAudioModule.kt`, needs a new Android build).
- Affects Member 1's app: needs Hassan's approval. No API or database change.

## 2026-11-30 - README files rewritten (Member 2)

- Root `README.md` now describes the project, its features, safety rules, architecture, team, tech stack,
  setup steps, tests and common problems; `docs/SETUP.md` stays the full guide.
- Rewrote `web/README.md`, `tests/README.md`, and the outdated `mobile/README.md`,
  `mobile/native/README.md` and `mobile/streaming/README.md` (they still described Azure voice, "visual AI
  pending" and https-only stream addresses). `multimedia/` READMEs were not touched.
- Documentation only, no code, API or database change. The `mobile/` READMEs need Hassan's approval.

## 2026-11-30 - Two-way caregiver call, private video, clearer warnings, spoken language (Member 2)

- Caregiver call is now two-way: the phone adds its microphone to the dashboard's WebRTC call
  (`mobile/native/src/voice/liveVoice.ts`) and the dashboard plays it (`web/dashboard/src/services/liveVoiceClient.js`).
  Audio still goes directly phone <-> browser; the backend WebSocket only passes the set-up messages.
- Video is private to its account: MediaMTX now asks the AI backend before every publish/watch
  (`authMethod: http` in `mobile/streaming/mediamtx.yml`, `web/ai-backend/app/media.py`). The phone and dashboard
  send a 60-second key (`POST /api/v1/media/token`) as `Authorization: Bearer`. The multimedia service still reads
  over RTSP from 127.0.0.1 without a key. The dashboard no longer forwards MediaMTX's `/v3` stream list.
  New endpoints, contract amendment still to add to `shared/contracts/api-v1.yaml`.
- `npm start` restarts MediaMTX when the laptop's Wi-Fi address changes (a stale address broke every stream).
- Obstacle warnings say what and where: `POST /api/v1/obstacle` (`web/ai-backend/app/obstacle.py`) names the
  thing with Gemini from one face-blurred picture ("Careful: a closed door straight ahead, about 80 centimeters
  away."); the phone says the distance alone if the AI takes over 2.5 s. Nothing is saved; never says "safe".
- Questions are asked and answered in the language spoken: Arabic script -> Arabic; Android 14+ language switching
  (en/ar/fr) when the phone's recognizer supports it (`mobile/native/src/voice/spokenLanguage.ts`, `recognition.ts`).
- Quiet "speech-timeout" errors and silent ends no longer count as failures, so listening is not paused after
  one answer (`mobile/native/src/session/controller.ts`).
- Affects Member 1's app and streaming config: needs Hassan's approval. No database change.

## 2026-11-30 - iPhone hears Arabic in English mode; Gemini backup request (Member 2)

- iPhone questions now go to the laptop's speech model (`stt?lang=auto`), which detects English, Arabic or French
  itself; Apple's recognizer listens in one language only, so Arabic in English mode came out as wrong English words.
  If the laptop voice is unreachable the phone recognizer takes over (and is used for the next minute).
  Android keeps its own recognizer. About 1 s slower per question on iPhone (`mobile/native/src/voice/localVoice.ts`).
- A Gemini reply slower than 3.5 s gets one backup copy of the request; the first answer wins
  (`GEMINI_HEDGE_SECONDS`, `web/ai-backend/app/vision_provider.py`). Slow answers use one extra request of quota.
- iPhone part affects Member 1's app: needs Hassan's approval and a check on a real iPhone.

## 2026-11-30 - Every camera question gets the measured distance (Member 2)

- The phone now sends its depth snapshot (centre distance + small picture) with every camera question, not only
  "what's in front of me?" (`mobile/native/src/session/controller.ts`). Before, "where are my keys?" or "is there a
  chair?" never had a distance, so the answer could not say how far.
- The backend adds the measured picture to every question about the current view (`web/ai-backend/app/depth.py`
  `measured_picture`); questions about the past and distance questions are unchanged. Faces are blurred before it
  leaves the laptop. Gemini still never guesses a distance: it gives the measured one only for the object at the
  exact centre of the picture.
- Phones without a depth reading (iPhones without LiDAR, Androids without ARCore depth) ask exactly as before.
- Affects Member 1's app: needs Hassan's approval and a check on the Galaxy A53 and an iPhone Pro.

## 2026-12-01 - Cleaner dashboard; card deck, defaults and full clear on the phone (Member 2)

- Dashboard: System status and Overview no longer show team members, ports or "MediaMTX"; the "Print answer slip"
  on Overview is removed (`ReceiptPrinter.jsx` deleted). Live camera and video errors use plain words.
- Phone Home: the quick questions are one fanned, stacked deck on every phone (`components/QuestionDeck.tsx`,
  `screens/questionDeckLayout.ts`). Before, it needed 390 dp, so a Samsung A53 (384 dp) got a plain scrolling row.
  The chosen card lifts and turns dark; it animates only with decorative motion on.
- "Hey Aether" and vibration are on from the first launch. Older installs that saved both off are turned on once
  (`defaults: 2` in the saved preferences); after that the user's choice is kept.
- Bug fix: Clear history in Settings only cleared the phone, so the questions stayed on the server and came back.
  It now clears the account on the server and the phone, like the History page.
- Not covered by any clear: saved camera frames (Visual memory). They are deleted after 24 hours; a "delete my
  frames" action needs a delete endpoint in multimedia (ahmadshifo's approval).
- Phone parts affect Member 1's app: need Hassan's approval and a check on the Galaxy A53 and an iPhone.

## 2026-12-01 - Readability pass: a short comment over every function (Member 2)

- Asked by Mhmd: every function and class in `web/`, `mobile/` (app, voice service, native modules) and
  `multimedia/` (api, database, processing, OCR service) now has a one-line comment above it saying what it does
  and where it is used, and files are split into parts with `# ---------- part ----------` lines.
- Comments and blank lines only: no code changed. All tests still pass (backend, multimedia 879, phone 198 + 122),
  phone tsc and lint clean, dashboard builds.
- Not commented: test files (their test names already say what they check) and one-off helper scripts.
- Touches Member 1's and Member 3's code: needs Hassan's and ahmadshifo's approval.

## 2026-12-01 - Fix: camera on but the assistant "can't see anything" (Member 2, multimedia change)

- Cause: the live reader (`multimedia/processing/video_capture.py`, PyAV) joins the phone's VP8 stream between
  key frames. Those first packets can't be decoded, PyAV raised `InvalidDataError` on the first one, the reader
  process died and reconnected, again and again (MediaMTX logs: RTSP read sessions of 1-2 s). No fresh picture
  reached memory, so `/ask` waited ~10 s and answered "I can't see anything from your camera yet".
- Fix: packets that can't be decoded yet are skipped until the next key frame (MediaMTX requests one from the
  phone every few seconds), still bounded by the existing `read_timeout_seconds` deadline.
- Test: `tests/test_video_capture.py` builds a real VP8 file that starts mid-stream; it failed before the fix
  and passes now. All 880 multimedia tests pass.
- Multimedia code (Member 3): needs ahmadshifo's approval.

## 2026-12-01 - Phone UI: black-and-white Mono design on Home, Assistant and History (Member 2)

- Built from the approved Option B Mono canvas (the newer mockups were not attached): Home hero card puts the face
  beside the line and Start; the latest answer is one row (question, answer, time). History cards show a
  TIME · LANG label, a not-sure tag, a bold question and the answer in a tinted box (amber when unsure).
  The Assistant status card shows the face next to the Assistant title while a session runs.
- Bottom bars unchanged: Android keeps ClassicBottomBar with the raised face; iPhone keeps GlassBottomBar with
  the face inside, its fallback and Reduce Transparency support. Web dashboard untouched.
- Presentation only; uses the existing theme tokens (light and dark) and handlers. Needs Hassan's approval.

## 2026-12-01 - Fix: live reader killed while still starting (Member 2, multimedia change)

- Found while testing on the A53: the live reader kept reconnecting every 3-4 s, so no fresh picture reached
  memory and camera questions answered "I can't see anything". The 5 s `LIVE_OPEN_TIMEOUT_SECONDS` covered
  starting a new Python process (spawn imports PyAV/OpenCV) plus the RTSP open; measured 3.9-5+ s on Windows,
  so the reader was killed at 5.0 s in a loop.
- Raised to 20 s (code default, `.env.example`, local `api/.env`); the 10 s read deadline still catches a dead
  stream. Test added. After the change the reader stayed connected and frames were saved. 881 tests pass.
- Also fixed on the dashboard (Member 2): Today card error (`safetyClient.summary` deleted by mistake in 1d4fcc2),
  "MIC ON" shown with no phone, Profile's hardcoded "Watching 1 session".
- Multimedia code (Member 3): needs ahmadshifo's approval.

## 2026-12-01 - Spoken answers too quiet (Member 2; Android part needs Hassan)

- The laptop voice's WAVs peak at only -10 to -12 dBFS. The backend voice proxy (`web/ai-backend/app/voice.py`,
  `louder()`) now turns tts/synthesize WAVs up to a -1 dBFS peak (at most 4x, so near-silence stays quiet):
  about 11 dB louder. Test: `tests/test_voice_loudness.py`.
- Second cause, not changed: Android plays answers with USAGE_VOICE_COMMUNICATION, i.e. the phone's CALL volume
  (on the A53 the call volume on the loudspeaker was 1/15 while media was 9/15). Proposed for Hassan:
  `AetherAudioModule.kt` play() -> USAGE_ASSISTANT (media volume, loudspeaker), then a new APK build.
  Until then: press volume-up while an answer is playing to raise the call volume.

## 2026-12-01 - Android: louder answers and smoother camera (Member 2, approved by Hassan)

- `modules/aether-audio/.../AetherAudioModule.kt`: answers play with USAGE_ASSISTANT (media volume, loudspeaker)
  instead of USAGE_VOICE_COMMUNICATION (call volume, 1/15 on the A53 loudspeaker). Caregiver calls unchanged.
- `modules/aether-depth/.../ArDepthCapturer.java`: the ARCore camera loop waited 66 ms between frames, capping
  video at about 15 fps (13 measured), which looked laggy. Now 33 ms (FRAME_INTERVAL_MS), so up to 30 fps.
  Depth still sampled every 100 ms. Both need a new APK build.

## 2026-12-01 - Phone: question and answer text not shown on the Assistant screen (Member 2, Mhmd's request)

- The Assistant screen no longer writes the question or the answer (the bottom answer panel and the text in the
  details sheet are removed). Answers are still spoken, can be replayed from the details sheet, and stay in History.
- JavaScript only (no new build). Affects Member 1's app: Hassan's approval.

## 2026-12-01 - Android questions use the laptop Whisper model too (Member 2, Mhmd's request)

- `mobile/native/src/voice/localVoice.ts`: questions on Android now go to the laptop speech model
  (`/api/v1/voice/stt?lang=auto`, Whisper) like on iPhone, instead of the phone's recognizer. Whisper detects
  English, Arabic or French by itself. If the laptop voice is unreachable, the phone recognizer still takes over
  with the notice. Trade-off: about 6 s per sentence on this laptop (measured), slower than the phone recognizer.
- JavaScript only. Affects Member 1's app: Hassan's approval.

## 2026-12-01 - Removed unused settings (Member 2; multimedia part needs ahmadshifo)

- AI backend (`.env.example` and local `.env`): removed `OPENAI_API_KEY`, `OPENAI_VISION_MODEL` and
  `OCR_DEFAULT_LANGUAGE`; the backend never read them (answers use Gemini only). The comment now says
  `AI_PROVIDER` is gemini.
- Multimedia (`api/.env.example`, local `api/.env`, `tests/test_setup.py`): removed `MULTIMEDIA_API_HOST` and
  `MULTIMEDIA_API_PORT`; nothing read them (`api/settings.py` reads `API_HOST`/`API_PORT`).
- Kept on purpose: multimedia's OpenAI settings. Its embedding model (`text-embedding-3-small`, not a chat
  model) is the only way to turn on search by meaning; empty key = off, as today.

## 2026-12-01 - Gemini only: OpenAI removed, search by meaning on Gemini (Member 2; multimedia part needs ahmadshifo)

- Mhmd's decision: the project uses only the Gemini key (OpenAI API needs separate paid credit).
- **Multimedia (needs ahmadshifo's approval):** search vectors now come from Gemini `gemini-embedding-001`
  at 1536 dimensions (`processing/embedding_service.py`, same `GEMINI_API_KEY`). Frames are embedded as
  `RETRIEVAL_DOCUMENT`, questions as `RETRIEVAL_QUERY`. `EMBEDDING_MODEL` and the `frames_embedding_model_valid`
  rule now name `gemini-embedding-001`; `python -m database.connection --init` (run by `npm start`) swaps the old
  rule on an existing database and clears only old OpenAI vectors, never frames. Captions/objects are Gemini only
  (`object_detector.py` keeps the shared pieces; the OpenAI class is gone; the `pipeline`/`live_runner` command
  lines use `gemini_vision.from_settings()`). Live memory treats a failed search vector like a failed caption:
  the frame is still saved, without a vector (`best_effort`). `openai` removed from both requirements files.
- **Mobile (needs Hassan's approval):** `scripts/team-stack.mjs` passes `GEMINI_API_KEY` instead of `OPENAI_API_KEY`.
- No API contract change.

## 2026-12-01 - AI-written daily summary (Member 2)

- New `GET /api/v1/summary/story?tz_offset=&language=en|ar|fr` -> `{story, status, written_at}`
  (`web/ai-backend/app/daily_story.py`). Gemini writes 3-5 sentences from today's questions/answers, saved frame
  captions/objects/text and the day's counts; never names people, never says "safe". Rewritten only when
  something new happened and at most every 5 minutes (quota). Dashboard: "Today, in words" on the Overview
  card with EN/AR/FR (Arabic right-to-left). Additive: `api-v1.yaml` should list it.

## 2026-12-01 - Live narration / unprompted warnings (Member 2; phone part needs Hassan's approval)

- New `POST /api/v1/narration {session_id, language}` -> `{say, reason}` and `DELETE /api/v1/narration/{session_id}`
  (`web/ai-backend/app/narration.py`). Uses the newest live frame (latest search, no AI call), asks Gemini only
  when the view changed (at most every 5 s, a still view every 30 s, never right after an obstacle warning),
  and drops repeats. Hazards first, then signs, then landmarks; never "safe"; never who a person is.
- **Mobile (needs Hassan's approval):** voice commands "start narration" / "stop narration" (EN/AR/FR) in
  `src/voice/commands.ts`; the loop in `src/session/controller.ts` asks every 3 s, speaks only while listening
  (never over the user, an answer, a call or an SOS), stops on camera off, session end, the daily AI limit or
  after 10 minutes; `teamApi.narrate` / `narrationStopped`; wired in `screens/Account.tsx`. JS only: no new
  native module, so an app reload is enough (no new APK).

## 2026-12-01 - Faster spoken answers (Member 2; needs Hassan's approval)

- Measured one answer: about 1.1 s waiting for the user to stop, about 6 s speech-to-text, about 2.5 s
  frames + Gemini, about 3.4 s text-to-speech. The voice steps, not the AI, were most of the wait.
- **Mobile (needs Hassan's approval):** the phone sends the app's language (`stt?lang=en|ar|fr`) instead of
  `lang=auto`, so Whisper runs once instead of twice; a question in another language than the one picked in
  the app is no longer auto-detected. The end-of-question quiet time is 0.9 s instead of 1.1 s
  (`src/voice/pcm.ts`). Tests updated.
- **Voice service (needs Hassan's approval):** `beam_size` 1 (env `STT_BEAM_SIZE`) and 5 synthesis steps
  instead of 8 (env `TTS_STEPS`). Shared `docker-compose.yml`: the speech-to-text container uses 8 CPU threads
  (`STT_THREADS`, 12 was slower), the voice keeps 4 (8 was slower).
- Result on this laptop: speech-to-text about 6 s -> about 2 s, first spoken sentence about 1.4 s -> about 0.9 s.
  No API contract change (`lang=auto` still works on the server).

## 2026-12-02 - Answer delays, narration, and frames every 2 s grouped by scene (Member 2)

- Measured causes of ~25 s answers: the phone waited up to 6 s for GPS before every question (no area was ever
  saved indoors), and `/ask` waited for multimedia `/frames/keep` (reading, caption and vector of each evidence
  frame) before replying.
  - **Backend:** `/ask` now replies first and keeps the evidence frames in the background. A `[ask]` line per
    answer shows the frame wait and AI time. No API change.
  - **Mobile (needs Hassan's approval):** a question waits at most 1 s for the optional area (`QUESTION_LOCATION_MS`).
- **Narration:** "the narration on" was heard as "the variation on". **Voice service (needs Hassan's approval):**
  beam 5 + hint words "Aether, narration" (`STT_HOTWORDS`). **Mobile:** "turn the narration on/off" phrasings and
  "variation" -> "narration" repair; the phone checks every 1 s. **Backend:** an unchanged view is dropped without
  an AI call; a changed view is looked at, at most every 2 s.
- **Multimedia (needs ahmadshifo's approval):** a frame is offered every 2 s (`LIVE_SAVE_EVERY_SECONDS=2`).
  A frame about the same as the current scene (same duplicate test as the selector) is saved with that scene's
  text, objects, caption and vector (no AI call), so similar frames are stored together and none is left without
  a description. A new scene is saved only when a caption can be made (`GeminiVisionService.ready()`, one caption
  per `GEMINI_CAPTION_MIN_SECONDS=5`); otherwise it is tried again a second later. `MultimediaPipeline.last_saved`
  keeps the last saved fields in RAM only. No schema or API change.
  Update the same night: the duplicate filter's thresholds split a hand-held scene into many captions, so
  "same scene" is now a 16x12 grey thumbnail difference <= 30 (`SCENE_DIFFERENCE`; measured: same view 5-22,
  new view 42-98). Answer frames kept through `/frames/keep` reuse the session's current scene description.
- **Dashboard:** Visual memory shows one card per scene (frames next to each other with the same description,
  at most 30 s apart) with a strip of its frames.
- Quota note: more frequent captions and narration use more of the Gemini free quota (about 15 requests a minute).

## 2026-12-02 - Few frames per scene, quick on change; narration uses the same level (Member 2)

- Mhmd: "as few images between" key frames and "the difference between them also small" (memory + narration).
- **Multimedia (needs ahmadshifo's approval):** the camera is checked every second (`LIVE_SAVE_EVERY_SECONDS=1`).
  A changed view is saved as soon as it can be described; while the view stays the same only one reminder frame
  is saved every `SCENE_REPEAT_SECONDS` (10), with the scene's description (no AI call).
- **Backend:** narration counts a view as changed at the same level (`SCENE_CHANGE` 30, was 9), compared with the
  last view the AI looked at; it still checks every second.

## 2026-12-02 - Answers waited for frame saving (Member 2)

- Cause of ~25 s answers with narration on: the memory analyzed and saved a new scene (text, caption, vector:
  up to 14 s, measured from captured_at vs created_at) inside the camera loop, so no fresh picture reached RAM;
  `/ask` then waited up to 8 s for one, sometimes answering "I can't see anything yet".
- **Multimedia (needs ahmadshifo's approval):** live sessions save new scenes on one worker thread
  (`CombinedLivePipeline(background=True)`); the camera loop only blurs, remembers and compares. A new view seen
  while the worker is busy is tried again a second later.
- **Mobile (needs Hassan's approval):** a question waits for the depth picture only while the depth camera is
  measuring (it waited its 2 s limit on every question while ARCore was not tracking).

## 2026-12-02 - Answers in about 2 s (branch feat/fast-answers, Member 2)

Goal from Mhmd: answers far faster, a human voice kept on every device, nothing paid (no model change).
- **Backend:** "what's in front of me" uses the newest frame taken at most 2 s before the question
  (`ASK_FRESH_BEFORE_SECONDS`) instead of waiting 1 s for one taken after it (`ASK_AFTER_SECONDS` now 0).
  The memory keeps a frame every second. Picture size is unchanged: phone frames are already 480x640 and a
  smaller one measured no faster (about 1.0 s for Gemini either way).
- **Mobile (needs Hassan's approval):** questions are heard by the phone's own recognizer, which writes the
  words while the user talks (hint words "Aether", "narration"); the laptop's Whisper remains for talking over
  an answer. This replaces the 2026-12-01 choice of Whisper for questions on Android. The question is sent
  without waiting for the History photo (saved at the same time); a known area is reused for 2 minutes and a
  new one is waited for at most 0.3 s; a 25 ms "heard" tick confirms the question at once. Development builds
  print a per-step stopwatch ("Aether timing") in the Metro window.
- Not done (paid): a streaming neural voice. The laptop voice stays; its first sentence is ready in about 1 s.
- **Voice (2026-12-02, needs Hassan's approval):** answers are spoken by the Azure neural voice first
  (`mobile/voice-service/app/azure_voice.py`: en-US Ava, ar-LB Layla, fr-FR Denise; Seraphina HD was tried and
  dropped by Mhmd as slower and unclear on the free quota; free F0 Speech resource in
  France Central, West Europe was refusing new customers). On any failure or after 3 s the local voice answers,
  and Azure is skipped for a minute. Key and region come from the root `.env` through docker-compose
  (`AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION`); empty = local voice only.
- **Distance (backend):** camera answers always say how far the main thing ahead is: the depth sensor's
  measurement when there is one, otherwise Gemini's estimate, which the answer must call an estimate
  ("roughly 2 meters away (estimated)", "(تقدير)", "(estimation)"). Replaces the earlier "never estimate" rule.
- **Gemini wait (backend):** measured 10 answers on one frame: median 1.6 s but some requests hung 12-24 s. The
  backup copy of a slow request now goes out after 1.5 s (was 3.5 s), a stuck request is dropped after 6 s
  (was 20 s) and the total is capped at 15 s (was 30 s). Re-measured: median 1.0 s, slow ones 2.5 s, worst 7 s.
- **Speech-to-text (2026-12-02, needs Hassan's approval):** questions are recorded on the phone again and sent to
  the laptop, which asks Azure speech-to-text first (short-audio REST, ar-LB / en-US / fr-FR, measured 0.7-1.0 s),
  then Whisper if Azure fails or the language is "auto" (Azure skipped for a minute after a failure), then the
  phone's own recognizer if the laptop is unreachable. This replaces the same day's "phone recognizer first" step,
  for better Lebanese Arabic. Free tier: 5 audio hours a month, one request at a time.
