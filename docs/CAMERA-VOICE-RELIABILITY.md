# Camera and speech reliability follow-up — 2026-11-29

Build 15 was installed, but the phone user still reported repeated scene answers,
missing camera views on later questions, and speech ending halfway even in silence.
The earlier synthetic voice tests did not establish physical iPhone acceptance.

## Changes by module

- Mobile: prefer advertised VP8 for video. Runtime MediaMTX logs repeatedly rejected
  iPhone H.264 frames with `NALU count (51) exceeds maximum allowed (50)`.
  Bound the ARKit colour output to 960 × 720 at 15 fps; sensor depth is unchanged.
- Multimedia: use PyAV 19.0.2 inside the existing killable RTSP worker. Each decoded
  frame supplies its own dimensions, supporting WebRTC resolution changes. Repeated
  presentation timestamps are dropped; identical pixels with advancing timestamps
  remain valid (a still scene must not trigger a reconnect loop).
- Multimedia: every sampled JPEG keeps its own ID and capture time, bounded by the
  existing RAM window/cap. Previously a near-duplicate reused an old JPEG and ID
  but advanced its timestamp, potentially retrieving the old archived image.
- AI backend: current-view questions wait for a frame after that request. They use
  the newest view and never fall back to the last two minutes. Questions explicitly
  about recent/past views retain that behavior. No fresh frame means an uncertain
  answer, never an invented view.
- Mobile/iOS: WAV playback goes through AVAudioPlayerNode and a speed unit in the
  same voice-processing AVAudioEngine as the microphone. Completion waits for
  dataPlayedBack; cancellation invalidates the playback identity first. WAV data
  and decoded PCM stay in RAM. This replaces AVAudioPlayer outside the echo path.
- Mobile: barge-in failure never starts system dictation over active speech.
  Old capture cleanup is idempotent; retired listeners cannot stop later answers.
  Partial stop words and unrelated declarative transcripts cannot interrupt an
  answer. Final Stop/SOS/commands and recognizable questions still can.
- Mobile: allow 1.1 seconds of silence inside a question instead of 0.65 seconds.
  The 15-second capture cap and EN/AR/FR automatic recognition remain.
- AI backend/mobile: a real French vision request timed out at the old 13-second
  budget. Use a 30-second total budget, with at most one transport retry; quota
  errors are not retried. The phone waits up to 60 seconds for the whole ask path.

## Validation

TypeScript and lint pass. Native UI: 95 passed. Native logic: 169 passed in the
iPhone workflow. Backend: 76 tests, 2 skipped. Multimedia: 879 passed, 79 opt-in
tests skipped in the broad offline run. Separate real stream checks passed below.
These counts are automated checks, not physical
microphone, acoustic echo cancellation or camera acceptance.

Real MediaMTX/FFmpeg checks passed for H.264 decoding, bounded analysis queues,
publisher disconnect/reconnect, and VP8. The VP8 test obtained three different
fresh images with one decoder connection. The real Gemini client correctly
answered synthetic red/green/blue images in English, Arabic and French. The
initial French request timed out; the follow-up completed in 1.25 seconds.
This small check confirms the configured provider works, not scene accuracy.
Two real-MySQL live tests also passed: JPEG persistence, search/HTTP retrieval,
session isolation, and fresh frames after a publisher reconnect. Their fixtures
create and remove only synthetic test accounts/sessions/frames.

iPhone build 16 succeeded from native commit `2465d25`:
https://github.com/ahmadshifo/Aether/actions/runs/46257365724
The Swift WAV checks cover sample conversion, stereo downmix, metadata chunks,
the full length of a 20-second buffer, and truncated/unsupported data. The later
commit `61464be` updates the vision timeout and Metro-served JavaScript, with no
additional native module changes.

The IPA checksum was verified and build 16 installed through Sideloadly on the
connected iPhone; the installer showed Done / 100% and the user confirmed the
installation. It then crashed when Start opened the session. Native logs reported
`com.apple.coreaudio.avfaudio: error -10868` in the playback closure. The supplied
phone video also shows the camera briefly opening before the app reloads.

The correction keeps the player/TimePitch graph at 48 kHz float mono, connects it
before starting the engine, and resamples each WAV into that format before
scheduling playback. Playback no longer rewires an already-running audio unit.
The build now exercises that same graph with macOS offline rendering, successively
feeding 16/24/44.1/48 kHz WAV inputs and checking duration and audible PCM output.
This supplements the WAV parser checks; it does not prove iPhone microphone/AEC
behavior.

The first replacement workflow stopped before compilation because its timeout
test still advanced only 40 seconds after the request budget became 60 seconds.
The test now checks that the request is pending at 59,999 ms, times out at 60,000 ms,
and still cancels immediately when explicitly aborted.

Replacement build 18 succeeded from commit `4a6f8cf`:
https://github.com/ahmadshifo/Aether/actions/runs/46260531147
All 169 logic tests, 95 UI tests, typecheck/lint, platform exports, and the native
WAV/graph rendering checks passed. The downloaded IPA's SHA-256 matched its build
manifest. Sideloadly selected that build-18 file, progressed from obtaining the
team ID to Done / 100%, and installed it on the connected iPhone. Physical
Start/greeting acceptance failed: the app stayed open but the user heard no speech
and recognition did not respond. Build 18 is not an accepted working release.

Direct, Aether-filtered iPhone logs subsequently showed
`iounit configuration changed > stopping the engine`. A playback completion arrived
about 0.4 seconds after starting longer audio: engine shutdown was being mistaken
for natural completion. Capture also remained stopped after the configuration
change. The follow-up observes that notification, invalidates old completion
callbacks, restarts capture with the new hardware format, and reschedules the
remaining PCM with a short overlap. Recovery is bounded; failures reject playback
or signal capture failure so device fallback can take over. A five-second missing
PCM watchdog prevents a successful startCapture call from leaving silent listening
forever. Real silence still produces PCM callbacks and does not trigger fallback.
The native rendering check also stops/restarts its graph mid-buffer and validates
the remaining audio. Physical acceptance of this follow-up is pending.

Build 19 (`bfc1028`) passed the native WAV, graph and interrupted-buffer rendering
checks, 169 logic tests and 97 UI tests, typecheck/lint and platform exports:
https://github.com/ahmadshifo/Aether/actions/runs/46264188127
Its IPA checksum matched the manifest. Sideloadly selected the build-19 IPA and
progressed from obtaining the team ID to Done / 100%. It is installed; the user
is checking the greeting and a spoken question with Aether-only device logs active.
The first build-19 phone run supplied real microphone PCM (45 chunks in the first
five-second diagnostic), completed local automatic STT and `/api/v1/ask` with HTTP
200, and played a 909,356-byte answer WAV from 15:14:15 to 15:14:27 local time before
natural completion. Capture then continued, and further ask/playback cycles also
completed. This establishes resumed native capture and full-duration playback
callbacks after the previously observed hardware stops. The user has not yet
confirmed audible completeness or accepted all EN/AR/FR and changed-scene tests.

## Phone acceptance after installing the updated binary

1. Start a session and ask three different questions, moving the camera to a
   clearly different object before each. Confirm each written/spoken answer is
   about the current view; check its History evidence image too.
2. Keep silent through a full answer in English, Arabic and French. Confirm its
   last sentence is heard. Then deliberately say Stop during an answer.
3. Ask Arabic with English selected, then French with Arabic selected. The spoken
   question should be recognized; the selected interface controls answer language.
4. Exercise camera off/on, Stop session, background/reopen, SOS cancellation and
   caregiver voice. Only intentional interruptions should cancel speech.
5. Check MediaMTX logs for negotiated VP8 and absence of H.264 NALU errors. Check
   that image capture times advance without repeated RTSP reconnects.

No database reset, user-history deletion or merge to main is part of this change.
