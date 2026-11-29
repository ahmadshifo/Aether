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

## Validation

TypeScript and lint pass. Native UI: 95 passed. Native logic: 167 passed before
two additional interruption regressions; the focused regression run passes 31
tests including those additions. Backend: 73 tests, 2 skipped. Multimedia:
879 passed, 79 opt-in tests skipped. Live stream and iPhone build checks are
recorded below when complete. These counts are automated checks, not physical
microphone, acoustic echo cancellation or camera acceptance.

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
