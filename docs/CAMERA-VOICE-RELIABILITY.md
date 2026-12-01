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
  Spoken Stop phrases and unrelated declarative transcripts cannot interrupt an
  answer. SOS, relevant commands and recognizable questions still can. Cancelling
  an active SOS countdown and the on-screen stop controls remain available.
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

On the next service restart, the user reported silence immediately on Start,
before a dashboard call. The voice service was healthy and TTS returned HTTP 200,
but iPhone logs showed its audio graph stopping after a hardware configuration
change and playback remaining pending until the app was closed. A full relaunch
restored the greeting and microphone PCM. The user then confirmed that a question
was recognized and its full answer was spoken. The event that left that earlier
audio session stuck has not been isolated.

Playback now has a JavaScript deadline derived from WAV duration and selected
speed, with eight seconds for startup/recovery. A missing native completion stops
playback and lets the existing, visible device-voice fallback run instead of
holding the greeting indefinitely. Cancellation also settles without depending on
the native completion callback. The same guard bounds the caregiver call chime.
Tests cover stuck native promises, cancellation, full slower answers, metadata
chunks, and greeting fallback. All 51 targeted voice/session/UI checks, typecheck,
and lint passed. This guard needs no native rebuild; physical automatic fallback
and dashboard-call acceptance still need verification.

The user subsequently reproduced the warning by pressing Start talking on the
dashboard. The call path restarted assistant recognition just before starting
WebRTC receive audio; the phone then entered system-recognition fallback. The
handover now awaits speech shutdown, announces the call, and leaves assistant
recognition paused while WebRTC owns audio. The camera and battery reporting stay
active. EN/AR/FR show a caregiver-call status and End live voice, without a Resume
button that could start a competing microphone. Spoken assistant commands are not
available during the call; end it with that button or Stop talking on the web.
Recognition resumes after the receiver closes its peer and clears speaker routing.
The receiver also bounds announcement/connection startup and reports development
ICE state and audio packet counts without recording audio. All 56 targeted UI/
voice tests and 21 controller tests, typecheck and lint passed. The next physical
web-to-phone call test is pending; this is not yet a verified live-call fix.

On a fresh launch with the handover change, native ICE and peer connection states
reached connected. The enabled, unmuted remote audio track received increasing
packet counts, decoded samples and nonzero audio energy. The user then confirmed
hearing the laptop's spoken words from the iPhone. They reported noise when the
devices were close together, consistent with acoustic feedback through the laptop
microphone and phone speaker; separation or phone headphones are advised for a
same-room test. Assistant recognition after ending this call is being checked
separately. No dashboard source changes or new native build were required.

## Nearby warnings and whole-app freeze follow-up

The user reports that enabling the under-two-metre warning stops STT/TTS, while
whole-app freezes also occur with that option disabled. These are separate
acceptance checks; disabling proximity speech is not a fix for the freeze.

Local PCM recognition previously reported only a final transcript. While the user
was speaking, the controller still considered itself idle/listening and could
cancel that recording to say a nearby warning. PCM now emits speech activity after
150 ms of voiced audio, before the final WAV or HTTP transcription. Device
recognition forwards its corresponding event too. A nearby obstacle can vibrate
during dictation but waits to speak. Brief automatic proximity speech does not
open a competing recognizer, and recognition resumes if the warning fails as well
as when it succeeds. Manual pause/stop and late callback guards still apply.

iPhone logs also flagged audio activation on the UI thread. Native audio session,
engine, recovery and playback operations now share a dedicated serial queue. Audio
notifications immediately enqueue work rather than synchronously changing the
engine inside Apple's callback; the progress timer uses that same queue. Apple
[documents that synchronous engine teardown in the configuration notification
can deadlock](https://developer.apple.com/documentation/foundation/nsnotification/name-swift.struct/avaudioengineconfigurationchange).
An explicit successful audio activation clears an old interruption latch. These
native changes require build 20 or later and are not yet verified on the phone.

The user also requested removing spoken Stop interruption. Stop aliases are
ignored during ordinary playback, including their generic-cancel path. On-screen
Stop controls and cancellation of an active SOS countdown remain available.

The focused local run passed 36 depth/PCM tests and 56 voice/session/UI tests,
plus TypeScript and lint. Tests reproduce early speech activity with no transcript,
warning playback failure, no concurrent warning dictation, stale events, and manual
pause during a pending warning. The complete local regression initially passed
175 logic tests and 108 UI tests (14 suites).

[iPhone build 20](https://github.com/ahmadshifo/Aether/actions/runs/46295498045)
succeeded for native commit `a23f9fd`, including the repeated mobile tests,
bundle exports, native audio/depth checks and arm64 Xcode compilation. Cheifo then
pushed `ce10bd8` on top of that commit, removing the fixed 18-second local capture
timeout and adding ten tests. The combined checkout passed 185 logic tests,
108 UI tests, TypeScript and lint. Only JavaScript and tests differ from the
build's commit, so Metro supplies this addition to build 20 without another IPA.
The IPA checksum was verified, and the user confirmed installation through
Sideloadly. The new phone capture records completed native WAV playback followed
by microphone capture restarting. No UI-unresponsiveness warning appeared in
that initial capture. This does not prove the freeze is resolved: user acceptance
with proximity warnings both off and on, and after a caregiver call, remains
pending. No app source is being edited during this acceptance run.

## Build 20 native crash discovered after initial success

The user reported successful operation followed by an unexpected exit. Four
Aether-only iPhone crash reports (2026-11-29, 20:59:41, 21:00:13, 21:00:46 and
21:01:28, Asia/Beirut) show the same `EXC_BAD_ACCESS / SIGSEGV` on `aether.audio`.
The stack passes through Foundation copying `Any?` into the deferred configuration
notification closure in `AetherAudioModule.definition()`. This is a native memory
access crash, not a server-connection error. The initial successful playback and
automated tests did not establish sustained device stability.

Source correction: observe only the current engine, ignore the notification
payload entirely, and enqueue an owned action through a cancellable monitor.
Retired monitors are invalidated and removed before engine teardown; stale events
cannot affect a replacement engine. Interruption callbacks copy only the numeric
type/options before enqueueing, without carrying a `Notification` across queues.
All engine mutations remain on the serial audio queue rather than the UI thread.

The user initially requested no new build, then a revert of the prepared patch.
Neither action changed the faulty handler in the installed build 20. On November
30 the user authorized a replacement iPhone build including Mahdi's new commits.
The correction is restored for that build. A native regression executable checks
notification payload release before deferred delivery, audio-queue isolation,
engine filtering, cancellation and 200 retired observers. It runs on the Mac
builder in strict Swift 6 mode before the app is compiled. Device validation of
the correction remains pending; do not report the crash as fixed on the phone
until the corrected binary is installed and tested.

## November 30 integration for the replacement build

Mahdi's commits `d121c14`, `af9386d` and `780ad3e` are included unchanged. Normal
questions now use the phone's selected-language speech recognizer; local Whisper
remains for speech during answer playback. This changes the earlier guarantee of
automatic EN/AR/FR recognition independent of interface language. System speech
may use Apple/Google services depending on device support and installed languages.
TTS stays local, with first-sentence playback while the remainder is synthesized.
Mahdi also removed the camera-on/off voice commands, improved Android microphone
and ARCore startup, and made caregiver calls survive a failed chime.

The local integration passed 186 logic tests, 111 UI tests (15 suites), TypeScript
and lint, plus the 17 affected assistant/history backend tests. A playback test
now awaits the actual mocked playback-start event instead of assuming a fixed
number of promise turns; cancellation assertions are preserved. Native compilation
and the new notification lifetime regression are checked on the Mac builder.

[iPhone build 22](https://github.com/ahmadshifo/Aether/actions/runs/46393799296)
succeeded for commit `f1fad9e`, including all three Mahdi commits above. Build 21
had stopped at a strict Swift warning in the new test's weak-reference declaration;
the retry changes that assertion without weakening the compiler checks. Build 22
passed 186 logic tests, 111 UI tests, TypeScript, lint and both bundle exports.
Its native checks passed notification payload lifetime, queue isolation, engine
filtering, cancellation and 200 retired observers, plus the existing WAV,
playback-graph, recovery and depth checks. The arm64 Xcode build succeeded.
This establishes build and regression-test success, not physical-device stability;
installation and the phone acceptance checks below remain pending.

The updated local Docker voice image is running. Synthetic English, Arabic and
French TTS requests each returned valid WAV audio, and the voice health endpoint
reports ready. These server checks do not establish iPhone microphone or speaker
behavior.

## Phone acceptance after installing the updated binary

1. Start a session and ask three different questions, moving the camera to a
   clearly different object before each. Confirm each written/spoken answer is
   about the current view; check its History evidence image too.
2. Keep silent through a full answer in English, Arabic and French. Confirm its
   last sentence is heard. Saying Stop must not interrupt it; the Stop button must.
3. Select English, Arabic and French in turn and ask in the selected language.
   Cross-language recognition is no longer guaranteed with Mahdi's system-ASR
   change; distinguish it from local automatic-language barge-in recognition.
4. Exercise Stop session, background/reopen, SOS cancellation and caregiver voice.
   Only intentional interruptions should cancel speech. Camera-on/off voice
   commands were removed by Mahdi's included changes.
5. Check MediaMTX logs for negotiated VP8 and absence of H.264 NALU errors. Check
   that image capture times advance without repeated RTSP reconnects.
6. With nearby warnings on, test a stationary obstacle under two metres from a
   safe stationary position. Hear one warning, then ask a question. Also begin a
   question before the obstacle becomes near: it must not discard the question.
7. Repeat session start/stop and caregiver call/end with nearby warnings both on
   and off. Confirm the whole interface responds, the preview updates, and normal
   recognition returns after ending the call. These physical checks are pending.

No database reset, user-history deletion or merge to main is part of this change.
