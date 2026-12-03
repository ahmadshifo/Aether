import type { Entry, HistoryLocation, Language, Phase, Photo } from '../shared/types.ts';
import { validTranscript } from '../voice/transcript.ts';
import type { Transport } from '../streaming/whip.ts';
import { sessionGreeting } from '../voice/sessionGreeting.ts';
import type { AskRequest, AskResponse } from '../services/teamApi.ts';
import { callContactName, commandCopy, detectCommand, isStopPhrase, isOwnVoice, isInterruptingQuestion, sosContactName, SOS_DELAY_SECONDS, type Command } from '../voice/commands.ts';
import { batteryWarning, connectionWarning, warningCopy, type Warning } from '../voice/warnings.ts';
import { batteryAnswer, connectionAnswer, dateAnswer, placeAnswer, timeAnswer, type Place } from '../voice/basics.ts';
import { ContactLookupError } from '../platform/contactErrors.ts';
import { contactCopy } from '../i18n/contactCopy.ts';
import { depthCopy } from '../i18n/depthCopy.ts';
import { questionLanguage } from '../voice/spokenLanguage.ts';
import { NearbyDetector, distanceIntent, freshReading, measuredMeters, validDepthSnapshot, type DepthReading, type DepthSnapshot, type DepthState } from './depth.ts';
// Development logging; __DEV__ does not exist when the logic tests run in plain Node.
// True in a development build (extra logs).
const dev = () => typeof __DEV__ !== 'undefined' && __DEV__;

// ---------- what the controller needs from the app ----------

// The camera the controller uses: release, depth readings, snapshots. Made by platform/camera.tsx.
export interface CameraHandle {
  url?: string; release(): void;
  onEnded?(listener: () => void): void;
  snapshot?(): Promise<{ uri: string; capturedAt: string } | undefined>;
  readDepth?(): DepthReading | null;
  depthSnapshot?(): Promise<DepthSnapshot | null>;
}
// result's language: the language the words were actually spoken in, when known (see voice/spokenLanguage.ts).
// Callbacks from speech recognition (voice/recognition.ts and localVoice.ts).
export interface RecognitionEvents { start(): void; speechStart?(): void; result(text: string, final: boolean, confidence?: number, language?: Language): void; end(): void; error(code: string): void }

// Everything the controller calls outside itself: voice, camera, server, storage. Wired up in screens/Account.tsx.
export interface SessionPorts {
  ask?(request: AskRequest, signal: AbortSignal): Promise<AskResponse>;
  location?(signal: AbortSignal, timeoutMs?: number): Promise<HistoryLocation | undefined>;
  preview: boolean; recognitionAvailable: boolean; streamingAvailable: boolean;
  uuid(): string; allowed(): boolean;
  prepareStart?(): Promise<void>;
  nearbyWarningsEnabled?(): boolean;
  sessionOpened?(signal: AbortSignal): Promise<void>;
  prepareRecognition?(signal: AbortSignal): Promise<void>;
  camera(signal: AbortSignal): Promise<CameraHandle>;
  recognition(language: Language, events: RecognitionEvents, signal: AbortSignal, options?: { duringPlayback?: boolean }): Promise<() => Promise<void>>;
  speak(text: string, language: Language, started: () => void): Promise<'done' | 'cancelled' | 'error'>;
  stopSpeech(): void | Promise<void>;
  publish(camera: CameraHandle, id: string, state: (value: Transport) => void): { start(): Promise<void>; stop(): void };
  register(action: 'start' | 'stop', id: string): Promise<void>;
  keepAwake(active: boolean): void;
  savePhoto?(snapshot: { uri: string; capturedAt: string }, valid: () => boolean): Promise<Photo | undefined>;
  discardPhoto?(photo?: Photo): void;
  discardSnapshot?(snapshot: { uri: string; capturedAt: string }): void;
  answer(entry: Entry): void;
  // Safety commands (all optional, so a phone without them still works):
  /** Sends the SOS alert to the server; resolves with the account's emergency number (or null). */
  sos?(sessionId: string): Promise<{ sos_number: string | null }>;
  /** The emergency number saved for this account, used when the alert itself could not be sent. */
  sosNumber?(): Promise<string | null>;
  /** Starts a phone call to the number. */
  call?(number: string): Promise<void>;
  /** Tells the server the user turned the camera off or on, so the dashboard can say so. */
  cameraPaused?(sessionId: string, paused: boolean): Promise<void>;
  /** Turns the flashlight on or off without a camera, so it keeps shining during the SOS call. */
  torch?(on: boolean): Promise<boolean>;
  /**
   * Looks in the phone's own contacts: the person named in "I need help, call Mom", or (name null) the contact
   * the user marked as their emergency contact (saved as "ICE ..." or "Emergency ..."). Null when none.
   */
  findContact?(name: string | null): Promise<{ name: string; number: string } | null>;
  /** Calls the listener with the battery level (0..1) and whether it is charging; returns a function to stop. */
  watchBattery?(listener: (level: number, charging: boolean) => void): () => void;
  /** The battery right now, or null when this build can't read it ("what's my battery?"). */
  batteryLevel?(): Promise<{ level: number; charging: boolean } | null>;
  /** Where the user is right now ("where am I?"): street and area from GPS, or why it can't say. */
  place?(signal: AbortSignal): Promise<Place>;
  /** Whether the internet and the Aether server can be reached right now ("am I connected?"). */
  connectivity?(): Promise<{ internet: boolean; server: boolean }>;
  /** Reading speed one step slower (-1) or faster (+1); the new rate, or null at the limit. */
  changeSpeechRate?(direction: -1 | 1): number | null;
  /** A short vibration: once = listening now, twice = the answer is ready, 'heard' = a tiny tick the moment a
   *  question is understood (when Vibrate is on in Settings). */
  buzz?(times: 1 | 2 | 'heard'): void;
  /** Sends the battery (0..100) to the dashboard. */
  reportBattery?(sessionId: string, battery: number, charging: boolean): Promise<void>;
  /** Names what is close ahead for the spoken warning ("Careful: a closed door straight ahead, about 80 centimeters away."). */
  obstacle?(request: { session_id: string; language: Language; near_m: number; depth: DepthSnapshot }, signal: AbortSignal): Promise<string>;
  /** Live narration: one new thing to say about the view ahead (or null), and why ("quota" / "no_ai" end it). */
  narrate?(request: { session_id: string; language: Language }, signal: AbortSignal): Promise<{ say: string | null; reason: string }>;
  /** Tells the server narration ended, so it forgets what it already said. */
  narrationStopped?(sessionId: string): Promise<void>;
}

// ---------- state ----------

// SOS steps shown on the assistant screen.
export type SosState = 'off' | 'countdown' | 'sending' | 'sent' | 'failed';

// What the assistant screen shows (phase, camera, answer, warnings...).
export type SessionState = { liveCall?: boolean; narrating?: boolean; active: boolean; id?: string; startedAt?: string; phase: Phase; camera: boolean; cameraUrl?: string; depthState?: DepthState; depthMessage?: string; transport: Transport; registry: 'off' | 'pending' | 'registered' | 'failed'; transcript: string; answer?: Entry; error: string; cameraError: string; voiceError: string; cameraPaused: boolean; sos: SosState };
const initial: SessionState = { active: false, phase: 'idle', camera: false, transport: 'off', registry: 'off', transcript: '', error: '', cameraError: '', voiceError: '', cameraPaused: false, sos: 'off' };

// ---------- the session controller ----------

// Live narration: how often the phone asks the server (it only calls the AI when the view changed), and when it stops.
// Every second: an unchanged view costs nothing (the server drops it without calling the AI).
export const NARRATION_EVERY_MS = 1000;
export const NARRATION_MAX_MS = 10 * 60 * 1000;
// How long a question waits for the optional area name saved in History.
export const QUESTION_LOCATION_MS = 300;

// Runs one assistant session: camera, listening, questions, answers, commands, SOS. Used by Account.tsx and AssistantScreen.tsx.
export class SessionController {
  private state = initial;
  private listeners = new Set<() => void>();
  private generation = 0;
  private questionGeneration = 0;
  private speechGeneration = 0;
  private recognitionGeneration = 0;
  private capture?: CameraHandle;
  private cameraGeneration = 0;
  private depthTimer?: ReturnType<typeof setInterval>;
  private narrationTimer?: ReturnType<typeof setInterval>;
  private narrationRequest?: AbortController;
  private narrationBusy = false;
  private narrationEnds = 0;
  private publisher?: ReturnType<SessionPorts['publish']>;
  private publisherGeneration = 0;
  private stopRecognition?: () => Promise<void>;
  private recognitionStartup?: Promise<() => Promise<void>>;
  private sessionStartup?: Promise<void>;
  private silencing = Promise.resolve();
  private request = new AbortController();
  private recognitionRequest?: AbortController;
  private questionRequest?: AbortController;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private sosTimer?: ReturnType<typeof setTimeout>;
  private sosName: string | null = null;  // who to call, when the SOS named someone ("call Mom")
  // Spoken warnings (battery, connection): said once each, and only while listening, never over the user or an answer.
  private warned = new Set<Warning>();
  private pendingWarnings: Warning[] = [];
  private stopBattery?: () => void;
  // During playback, commands and new questions can interrupt; spoken Stop is ignored.
  // stoppedBy is the speech it stopped; interruption is what the user said, handled once the speech has ended.
  private stopListener?: Promise<() => Promise<void>>;
  private stopRequest?: AbortController;
  private stoppedBy = 0;
  private interruption?: { token: number; text: string; command: Command | null; language?: Language };
  private buzzWhenListening = false;
  liveHangup?: () => void;
  private lastBattery = '';  // one buzz when listening starts again after the phone has spoken
  private linkConnected = false;  // the video link has been connected since the camera started
  private lostSaid = false;  // "I lost the connection" was said and "Connected again" hasn't been yet
  private retries = 0;
  private lastQuestion = '';
  private lastAt = 0;
  private language: Language = 'en';
  private ports: SessionPorts;

  // Takes the ports from Account.tsx.
  constructor(ports: SessionPorts) { this.ports = ports; }

  // Current state for React (useSyncExternalStore).
  getSnapshot = () => this.state;

  // Lets React re-render when the state changes.
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };

  // Merges a change into the state and tells the screen.
  private set(patch: Partial<SessionState>) { this.state = { ...this.state, ...patch }; this.listeners.forEach(fn => fn()); }

  // True while this session (generation g) is still the running one.
  private valid(g: number) { return g === this.generation && this.state.active && this.ports.allowed(); }

  // ---------- starting ----------

  // Start button or "Hey Aether": opens session, voice and camera, greets, then listens.
  async start(language: Language) {
    if (!this.ports.allowed() || this.state.active) return;
    this.ports.stopSpeech(); const token = ++this.speechGeneration;
    const g = ++this.generation; this.language = language; this.request = new AbortController(); this.retries = 0; this.lastQuestion = '';
    const id = this.ports.uuid();
    this.set({ ...initial, active: true, id, startedAt: new Date().toISOString(), phase: 'starting' });
    this.ports.keepAwake(true);
    this.warned = new Set(); this.pendingWarnings = []; this.linkConnected = false; this.lostSaid = false;
    this.lastBattery = '';
    this.stopBattery = this.ports.watchBattery?.((level, charging) => {
      if (!this.valid(g)) return;
      this.reportBattery(level, charging);
      const warning = batteryWarning(level, charging, this.warned);
      if (warning) this.warn(warning);
    });
    const pending = this.openSession(g, id, token);
    this.sessionStartup = pending;
    try { await pending; } finally { if (this.sessionStartup === pending) this.sessionStartup = undefined; }
  }

  // Registers the session with the server (POST /streams/start).
  private async openSession(g: number, id: string, token: number) {
    // Release wake-word dictation before feedback, camera acquisition, or greeting playback.
    try { await this.ports.prepareStart?.(); }
    catch { if (this.valid(g)) { this.stop(); this.set({ phase: 'error', voiceError: 'recognition_failed' }); } return; }
    if (!this.valid(g)) return;
    await this.silenceInput();
    if (!this.valid(g)) return;
    await this.ports.sessionOpened?.(this.request.signal).catch(() => {});
    if (!this.valid(g)) return;
    const camera = this.openCamera(g, id);
    const voice = this.ports.recognitionAvailable ? this.openVoice(g, token) : Promise.resolve();
    await Promise.allSettled([camera, voice]);
    if (!this.valid(g)) return;
    if (!this.ports.recognitionAvailable && this.state.phase !== 'paused') this.set({ phase: 'unavailable', voiceError: 'native_required' });
  }

  // Prepares the voice (local laptop voice or the phone's).
  private async openVoice(g: number, token: number) {
    const valid = () => this.valid(g) && token === this.speechGeneration;
    if (!valid()) return;
    try { await this.ports.prepareRecognition?.(this.request.signal); }
    catch { if (valid()) { this.stop(); this.set({ phase: 'error', voiceError: 'recognition_denied' }); } return; }
    if (!valid()) return;
    // The microphone is off for the entire greeting; never store it as a question or answer.
    this.set({ phase: 'greeting' });
    const result = await this.ports.speak(sessionGreeting[this.language], this.language, () => {}).catch(() => 'error' as const);
    if (!valid()) return;
    this.buzzWhenListening = true;
    await this.listen(g);
    if (valid() && result === 'error') this.set({ voiceError: 'tts_failed' });
  }

  // Opens the camera and starts sending video and watching depth.
  private async openCamera(g: number, id: string) {
    const token = ++this.cameraGeneration;
    const current = () => this.valid(g) && token === this.cameraGeneration && !this.state.cameraPaused;
    try {
      const capture = await this.ports.camera(this.request.signal);
      if (!current()) { capture.release(); return; }
      this.capture = capture; this.set({ camera: true, cameraUrl: capture.url });
      this.monitorDepth(g, capture);
      capture.onEnded?.(() => {
        if (current() && this.capture === capture) this.pauseCamera(g);
      });
      if (!current()) return;
      if (!this.ports.streamingAvailable) return;
      this.set({ registry: 'pending' });
      void this.ports.register('start', id).then(() => {
        if (this.valid(g)) this.set({ registry: 'registered' });
        else void this.ports.register('stop', id).catch(() => {});
      }).catch(() => { if (this.valid(g)) this.set({ registry: 'failed' }); });
      this.publishCamera(g, id, capture);
    } catch { if (current()) this.set({ camera: false, cameraError: 'camera_denied', depthState: 'unavailable' }); }
  }

  // Checks depth readings and starts nearby-obstacle warnings.
  private monitorDepth(g: number, camera: CameraHandle) {
    clearInterval(this.depthTimer);
    const read = camera.readDepth;
    this.set({ depthState: read ? 'waiting' : 'unavailable' });
    if (!read) return;
    const detector = new NearbyDetector();
    this.depthTimer = setInterval(() => {
      if (!this.valid(g) || this.capture !== camera) return;
      const now = Date.now();
      const reading = read();
      const status = detector.update(reading, now);
      const enabled = this.ports.nearbyWarningsEnabled?.() !== false;
      const visual = status === 'near' && !enabled ? 'measuring' : status;
      if (visual !== this.state.depthState) this.set({ depthState: visual });
      if (!enabled || status !== 'near' || this.state.liveCall || this.state.sos === 'countdown' || this.state.sos === 'sending' || this.state.phase === 'paused') return;
      if (detector.takeHaptic(now)) this.ports.buzz?.(2);
      if (this.obstacleBusy || !this.canWarn(now) || !detector.takeAlert(now)) return;
      void this.obstacleWarning(g, camera, reading?.nearM, detector);
    }, 200);
  }
  private obstacleBusy = false;
  /** When the microphone started hearing sound with no words yet (room noise), else undefined. */
  private noiseSince?: number;
  /** True once the recognizer returned words in the current listening round. */
  private heardWords = false;

  // A warning may be spoken while the phone only waits for a question, restarts the microphone, or has heard
  // nothing but noise for 2 s. Words in progress keep it quiet, so it never talks over a question.
  private canWarn(now: number) {
    const noise = this.state.phase === 'hearing' && !this.heardWords;
    if (!noise) this.noiseSince = undefined;
    else this.noiseSince ??= now;
    return ['listening', 'unavailable', 'starting'].includes(this.state.phase)
      || (this.noiseSince !== undefined && now - this.noiseSince >= 2000);
  }
  /** Says what is close, where and how far. Waits at most 2.5 s for the AI to name it; else says the distance alone. */

  // Says what is near (POST /obstacle), or just the distance if the server is slow.
  private async obstacleWarning(g: number, camera: CameraHandle, nearM: number | undefined, detector: NearbyDetector) {
    this.obstacleBusy = true;
    try {
      const lang = this.language, copy = depthCopy[lang];
      let text: string = measuredMeters(nearM) ? copy.nearAt(nearM) : copy.near;
      if (this.ports.obstacle && camera.depthSnapshot && this.state.id && measuredMeters(nearM)) {
        const request = new AbortController(), timer = setTimeout(() => request.abort(), 2500);
        try {
          const picture = await Promise.race([camera.depthSnapshot(), new Promise<null>(done => request.signal.addEventListener('abort', () => done(null)))]);
          if (picture && validDepthSnapshot(picture) && !request.signal.aborted)
            text = await this.ports.obstacle({ session_id: this.state.id, language: lang, near_m: nearM, depth: picture }, request.signal);
        } catch { /* Slow or no AI: the distance alone is still a useful warning. */ }
        finally { clearTimeout(timer); }
      }
      // The user may have started speaking, asked something or ended the session meanwhile.
      if (!this.valid(g) || this.capture !== camera || this.state.liveCall || lang !== this.language) return;
      // Not a good moment (the user is talking or waiting for an answer): try again later instead of dropping it.
      if (!this.canWarn(Date.now())) { detector.retryAlert(); return; }
      if (dev()) console.info('Aether obstacle warning', text);
      // A brief automatic alert owns audio until it finishes. Do not open a
      // second recognizer over it, and never strand input if warning TTS fails.
      await this.speakText(text, lang, true, { interruptible: false, resumeOnError: true });
    } finally { this.obstacleBusy = false; }
  }

  // ---------- live narration ----------

  // "Start narration": asks the server every few seconds what is new ahead, for at most 10 minutes.
  private startNarration(g: number) {
    this.stopNarration(false);
    this.narrationEnds = Date.now() + NARRATION_MAX_MS;
    this.set({ narrating: true });
    this.narrationTimer = setInterval(() => { void this.narrationStep(g); }, NARRATION_EVERY_MS);
  }

  // "Stop narration", camera off, SOS or session end. tellServer: let the server forget what it said.
  private stopNarration(tellServer = true) {
    clearInterval(this.narrationTimer); this.narrationTimer = undefined;
    this.narrationRequest?.abort(); this.narrationRequest = undefined;
    if (!this.state.narrating) return;
    this.set({ narrating: false });
    if (tellServer && this.state.id) void this.ports.narrationStopped?.(this.state.id).catch(() => {});
  }

  /** One narration step: says the server's new line, only while Aether is just listening (never over the user,
   *  an answer, a call or an SOS). The user can talk over it like any answer. */
  private async narrationStep(g: number) {
    if (!this.valid(g) || !this.state.narrating || !this.ports.narrate) return;
    const copy = commandCopy[this.language];
    if (Date.now() > this.narrationEnds) { this.stopNarration(); await this.say(copy.narrationTimeout); return; }
    if (this.narrationBusy || this.obstacleBusy || this.state.liveCall || this.state.sos === 'countdown' || this.state.sos === 'sending'
      || this.state.cameraPaused || !this.state.id || !['listening', 'unavailable'].includes(this.state.phase)) return;
    this.narrationBusy = true;
    const lang = this.language, request = new AbortController(), timer = setTimeout(() => request.abort(), 8000);
    this.narrationRequest = request;
    try {
      const reply = await this.ports.narrate({ session_id: this.state.id, language: lang }, request.signal);
      if (!this.valid(g) || !this.state.narrating || lang !== this.language) return;
      if (reply.reason === 'quota' || reply.reason === 'no_ai') {
        this.stopNarration();
        await this.say(reply.reason === 'quota' ? copy.narrationLimit : copy.narrationUnavailable);
        return;
      }
      if (!reply.say || !['listening', 'unavailable'].includes(this.state.phase)) return;
      if (dev()) console.info('Aether narration', reply.say);
      await this.speakText(reply.say, lang, true, { resumeOnError: true });
    } catch { /* A slow or failed step is skipped; the next one tries again. */ }
    finally {
      clearTimeout(timer); this.narrationBusy = false;
      if (this.narrationRequest === request) this.narrationRequest = undefined;
    }
  }

  // Sends the camera to the video server (WebRTC/WHIP).
  private publishCamera(g: number, id: string, capture: CameraHandle) {
    const p = ++this.publisherGeneration;
    this.publisher?.stop(); this.publisher = undefined;
    const valid = () => this.valid(g) && p === this.publisherGeneration;
    this.set({ transport: 'connecting' });
    try {
      const publisher = this.ports.publish(capture, id, transport => { if (valid()) this.linkChanged(transport); });
      this.publisher = publisher;
      void publisher.start().catch(() => { if (valid()) this.set({ transport: 'failed' }); });
    } catch { if (valid()) this.set({ transport: 'failed' }); }
  }
  /** The video link changed: show it, and say so when it drops or comes back. */

  // Says "connection lost" / "connected again" when the video link changes.
  private linkChanged(transport: Transport) {
    const warning = connectionWarning(this.state.transport, transport, this.linkConnected, this.lostSaid);
    if (transport === 'connected') { this.linkConnected = true; this.lostSaid = false; }
    else if (warning) this.lostSaid = true;
    this.set({ transport });
    if (warning) this.warn(warning);
  }
  /** The dashboard shows the battery: sent when the whole percent or charging changes. */

  // Sends the battery to the server and warns at 20 % and 10 %.
  private reportBattery(level: number, charging: boolean) {
    if (!this.state.id || !(level >= 0 && level <= 1)) return;
    const key = `${Math.round(level * 100)}:${charging}`;
    if (key === this.lastBattery) return;
    this.lastBattery = key;
    void this.ports.reportBattery?.(this.state.id, level * 100, charging).catch(() => { this.lastBattery = ''; });
  }

  // ---------- caregiver call ----------

  // A caregiver call starts: pause listening and let the call use the audio.
  async beginLiveVoice(announce: () => Promise<void>) {
    const g = this.generation;
    if (!this.valid(g) || this.state.sos === 'countdown' || this.state.sos === 'sending') return false;
    this.questionGeneration++; this.questionRequest?.abort(); this.speechGeneration++;
    await this.ports.stopSpeech(); await this.endStopListener(); await this.silenceInput();
    if (!this.valid(g)) return false;
    this.set({ liveCall: true, phase: 'greeting', voiceError: '' });
    await announce();
    if (!this.valid(g) || !this.state.liveCall) return false;
    // WebRTC owns audio during a caregiver call. A second microphone engine
    // can stop its playout and falsely trigger the device-recognition fallback.
    this.set({ phase: 'paused' }); return true;
  }

  // The call ended: go back to listening.
  finishLiveVoice() {
    if (!this.state.liveCall) return;
    this.set({ liveCall: false });
    this.ports.stopSpeech();
    if (this.state.active) void this.listen(this.generation);
  }

  // Hang up button.
  endLiveVoice() { if (this.liveHangup) this.liveHangup(); else this.finishLiveVoice(); }
  /** Says a warning now if the phone is just listening; otherwise as soon as it is listening again. */

  // ---------- spoken warnings ----------

  // Queues a battery or connection warning to say once.
  private warn(warning: Warning) {
    // A newer connection warning replaces an older one that wasn't said yet ("lost" then "back" = nothing to say).
    if (warning === 'connectionBack' && this.pendingWarnings.includes('connectionLost')) {
      this.pendingWarnings = this.pendingWarnings.filter(item => item !== 'connectionLost');
      return;
    }
    if (!this.pendingWarnings.includes(warning)) this.pendingWarnings.push(warning);
    if (this.state.phase === 'listening') this.sayWarnings();
  }

  // Says the queued warnings when the assistant is listening.
  private sayWarnings() {
    if (this.state.liveCall || !this.pendingWarnings.length || this.state.sos === 'countdown' || this.state.sos === 'sending') return;
    const text=this.pendingWarnings.map(warning => warningCopy[this.language][warning]).join(' ');
    this.pendingWarnings=[]; void this.say(text);
  }

  // Retry button after the video stream failed.
  retryStream() {
    const g = this.generation, id = this.state.id;
    if (!this.valid(g) || !id || !this.capture || !this.ports.streamingAvailable) return;
    if (this.state.registry === 'failed') {
      this.set({ registry: 'pending' });
      void this.ports.register('start', id).then(() => {
        if (this.valid(g)) this.set({ registry: 'registered' });
        else void this.ports.register('stop', id).catch(() => {});
      }).catch(() => { if (this.valid(g)) this.set({ registry: 'failed' }); });
    }
    if (this.state.transport === 'failed') this.publishCamera(g, id, this.capture);
  }

  // ---------- listening ----------

  // Listens for one question or command and handles what was heard.
  private async listen(g: number) {
    if (!this.valid(g) || !this.ports.recognitionAvailable || this.state.liveCall) return;
    await this.silenceInput();
    if (!this.valid(g) || this.state.liveCall) return;
    const r = ++this.recognitionGeneration;
    const request = new AbortController(); this.recognitionRequest = request;
    const valid = () => this.valid(g) && r === this.recognitionGeneration && !request.signal.aborted;
    this.heardWords = false;
    this.set({ phase: 'starting', voiceError: '' });
    try {
      const pending = Promise.resolve().then(() => !valid() ? async () => {} : this.ports.recognition(this.language, {
        start: () => {
          if (!valid()) return;
          // Native PCM can arrive before startCapture's promise settles.
          if (this.state.phase === 'hearing') return;
          this.set({ phase: 'listening' });
          if (this.buzzWhenListening && !this.pendingWarnings.length) { this.buzzWhenListening = false; this.ports.buzz?.(1); }
          this.sayWarnings();
        },
        speechStart: () => {
          if (valid() && ['starting', 'listening'].includes(this.state.phase)) this.set({ phase: 'hearing' });
        },
        result: (text, final, confidence, spoken) => {
          if (!valid() || !['starting', 'listening', 'hearing'].includes(this.state.phase)) return;
          if (text.trim()) this.heardWords = true;
          this.set({ transcript: text, phase: 'hearing' });
          if (!final) return;
          // Spoken commands (SOS, cancel, read it again) are handled here, never sent as questions.
          if (this.state.liveCall && /^(stop|end (?:live )?(?:voice|call)|hang up|أوقف المكالمة|انهاء المكالمة|أنهِ المكالمة|arrête|raccroche|terminer l'appel)[.!؟?]*$/i.test(text.trim())) { this.endLiveVoice(); return; }
          const command = detectCommand(text);
          if (command) { this.retries = 0; void this.command(command, text); return; }
          // While an SOS countdown runs, only "cancel" is listened to.
          if (this.state.sos === 'countdown') return;
          if (this.state.liveCall) { this.retries = 0; return; }
          if (validTranscript(text, confidence)) { this.retries = 0; void this.question(text, 'speech', spoken); }
        },
        end: () => {
          if (!valid() || !['starting', 'listening', 'hearing'].includes(this.state.phase)) return;
          // Listening ended with nothing said: that is silence, not a failure. Counting it paused the microphone
          // after a few quiet seconds, so Aether seemed to answer only one question.
          if (this.state.phase === 'listening') this.retries = 0;
          if (dev()) console.info('Aether listen: ended', this.state.phase, this.retries);
          this.retry(g);
        },
        error: code => {
          if (!valid()) return;
          if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(code)) { this.stop(); this.set({ phase: 'error', voiceError: 'recognition_denied' }); }
          else if (code === 'language-not-supported') { this.pause(); this.set({ voiceError: 'language_unavailable' }); }
          // Silence is not a failure: someone may take their time before asking, so it never uses up the retries.
          else {
            // Android says "no-speech" or "speech-timeout" when the user is just quiet for a while.
            const silence = code === 'no-speech' || code === 'speech-timeout';
            if (silence) this.retries = 0;
            if (dev()) console.info('Aether listen: error', code, this.retries);
            this.set({ voiceError: silence ? 'silence' : 'recognition_failed' }); this.retry(g);
          }
        },
      }, request.signal));
      this.recognitionStartup = pending;
      const stop = await pending;
      if (this.recognitionStartup === pending) this.recognitionStartup = undefined;
      if (!valid()) { await stop(); return; }
      this.stopRecognition = stop;
    } catch {
      if (valid()) { this.stop(); this.set({ phase: 'error', voiceError: 'recognition_denied' }); }
    }
  }

  // Tries listening again after a short wait (errors, silence).
  private retry(g: number) {
    if (this.retryTimer) return;
    if (++this.retries > 3) { this.pause(); this.set({ voiceError: 'recognition_failed' }); return; }
    this.set({ phase: 'starting' });
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; if (this.valid(g)) void this.listen(g); }, 400 * this.retries);
  }

  // Stops the microphone before speaking.
  private async silenceInput() {
    this.recognitionGeneration++; this.recognitionRequest?.abort(); this.recognitionRequest = undefined;
    clearTimeout(this.retryTimer); this.retryTimer = undefined;
    const stop = this.stopRecognition, pending = this.recognitionStartup;
    this.stopRecognition = undefined; this.recognitionStartup = undefined;
    const previous = this.silencing;
    this.silencing = Promise.allSettled([previous, stop ? stop() : pending?.then(release => release())]).then(() => {});
    await this.silencing;
  }

  // ---------- questions ----------

  // A typed question (preview builds only).
  async typedQuestion(text: string) { if (this.ports.preview) await this.question(text, 'typed'); }

  // One question: local distance, depth snapshot, photo, POST /ask, then speak the answer.
  private async question(text: string, input: 'speech' | 'typed', spoken?: Language) {
    const g = this.generation;
    // Stopwatch (development builds only): one line per step in the Metro window, no question text.
    const started = Date.now();
    const lap = (step: string) => { if (dev()) console.info(`Aether timing: ${step} at +${Date.now() - started} ms (t=${Date.now()})`); };
    lap('question received');
    if (this.state.liveCall) return;
    if (!this.valid(g) || ['greeting', 'processing', 'speaking', 'paused'].includes(this.state.phase) || !validTranscript(text)) return;
    const normalized = text.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
    if (normalized === this.lastQuestion && Date.now() - this.lastAt < 4500) return;
    this.lastQuestion = normalized; this.lastAt = Date.now();
    // With the camera off there is nothing to look at: say so instead of asking the server.
    if (this.state.cameraPaused) { await this.say(commandCopy[this.language].cameraOffQuestion); return; }
    // Ask and answer in the language the user spoke (Arabic words -> Arabic answer), even if the app is set to another.
    const appLanguage = this.language, lang = questionLanguage(text, spoken, appLanguage);
    const q = ++this.questionGeneration, questionId = this.ports.uuid();
    const valid = () => this.valid(g) && q === this.questionGeneration && appLanguage === this.language;
    if (dev() && lang !== appLanguage) console.info('Aether: question spoken in', lang);
    const intent = distanceIntent(text);
    this.set({ phase: 'processing', transcript: text, error: '', depthMessage: undefined });
    const copy = depthCopy[lang];
    const local = async (reply: string) => {
      if (!valid()) return;
      this.set({ depthMessage: reply });
      await this.speakText(reply, lang, true);
    };
    if (intent === 'center') {
      if (!this.capture?.readDepth) { await local(copy.unavailable); return; }
      const reading = this.capture.readDepth();
      await local(reading && freshReading(reading.timestampMs) && measuredMeters(reading.centerM) ? copy.measured(reading.centerM) : copy.aim);
      return;
    }
    if (intent === 'target' && !this.capture?.depthSnapshot) { await local(copy.unavailable); return; }
    const request = new AbortController(); this.questionRequest = request;
    // Capture at final question time, before speech shutdown or any answer work.
    // Every camera question also sends the depth snapshot when the camera has one, so the answer can say how far
    // the object at the centre is ("where are my keys?", "is there a chair?", not only "what's in front of me?").
    // The server uses it only for questions about the current view. Without one it is asked exactly as before.
    // Only wait for it when the depth camera is measuring right now: while ARCore is not tracking (phone still or
    // dark), the snapshot waited its whole 2 s limit for nothing on every question.
    const reading = this.capture?.readDepth?.();
    const measuring = !!reading && freshReading(reading.timestampMs) && measuredMeters(reading.centerM);
    const depthFrame = intent === 'target' || measuring ? this.capture?.depthSnapshot?.().catch(() => null) : undefined;
    // The History photo is taken and saved at the same time as the question is answered: the answer never
    // waits for it (it used to be taken and saved first).
    const photoTask = (intent ? Promise.resolve(undefined) : this.capture?.snapshot?.().catch(() => undefined) ?? Promise.resolve(undefined))
      .then(snapshot => {
        if (!snapshot) return undefined;
        if (!valid()) { this.ports.discardSnapshot?.(snapshot); return undefined; }
        return this.ports.savePhoto?.(snapshot, valid).catch(() => undefined);
      });
    // The area saved with the question is optional: a known area comes at once, otherwise wait at most
    // QUESTION_LOCATION_MS (indoors GPS often never answers). Without it the question is asked as usual.
    const place = this.ports.location?.(request.signal, QUESTION_LOCATION_MS).catch(() => undefined);
    // A tiny tick: the question was understood and is being answered.
    this.ports.buzz?.('heard');
    await this.silenceInput();
    lap('microphone stopped');
    const depth = await depthFrame;
    lap(`depth ${depth ? 'ready' : 'skipped'}`);
    const discardPhoto = () => { void photoTask.then(photo => this.ports.discardPhoto?.(photo)); };
    if (!valid()) { discardPhoto(); return; }
    if (intent === 'target' && !validDepthSnapshot(depth ?? null)) {
      request.abort();
      if (this.questionRequest === request) this.questionRequest = undefined;
      await local(copy.aim); return;
    }
    const location = await place;
    lap(`area ${location ? 'ready' : 'skipped'}`);
    if (!valid()) { discardPhoto(); return; }
    let result: Pick<Entry, 'answer' | 'provenance' | 'uncertain' | 'evidenceFrameIds' | 'location'>;
    try {
      if (!this.ports.ask) throw Error('answers_unavailable');
      const response = await this.ports.ask({ session_id: this.state.id!, question_id: questionId, question: text.trim(), language: lang,
        ...(location ? { location } : {}), ...(depth && validDepthSnapshot(depth) ? { depth } : {}) }, request.signal);
      lap('answer received from server');
      result = { answer: response.answer, provenance: 'server', uncertain: response.uncertain, evidenceFrameIds: response.evidence_frame_ids, ...(response.location ? { location: response.location } : {}) };
    } catch (error) {
      discardPhoto();
      if (valid()) { this.lastQuestion = ''; this.set({ phase: 'paused', error: error instanceof Error ? error.message : 'server_unavailable' }); }
      return;
    } finally { if (this.questionRequest === request) this.questionRequest = undefined; }
    const photo = await photoTask;
    lap('photo saved');
    if (!valid()) { this.ports.discardPhoto?.(photo); return; }
    const entry: Entry = { id: this.ports.uuid(), questionId, sessionId: this.state.id!, question: text.trim(), ...result, language: lang, input, createdAt: new Date().toISOString(), ...(photo ? { photo } : {}) };
    this.set({ answer: entry }); this.ports.answer(entry);
    this.ports.buzz?.(2);  // two buzzes: the answer is ready
    lap('speaking starts');
    await this.play(entry, true);
    lap('answer finished');
  }

  // ---------- speaking ----------

  // Replays a saved answer (History or "read it again").
  async replay(entry: Entry) { if (this.ports.allowed()) await this.play(entry, this.state.active && this.state.phase !== 'paused' && entry === this.state.answer); }

  // Speaks an answer.
  private play(entry: Entry, resume: boolean) { return this.speakText(entry.answer, entry.language, resume); }
  /** Says a short sentence in the session's language, then goes back to listening. */

  // Speaks a short sentence in the session language.
  private say(text: string) { return this.speakText(text, this.language, true); }
  /** Releases question dictation before speaking; a separate guarded listener handles interruptions.
   *  Resolves to true only when the whole text was spoken (not stopped, replaced or talked over). */

  // Speaks text (local voice or phone voice), listens for interruptions, then resumes listening.
  private async speakText(text: string, language: Language, resume: boolean,
    options: { interruptible?: boolean; resumeOnError?: boolean } = {}): Promise<boolean> {
    if (this.state.liveCall) { if (resume) void this.listen(this.generation); return false; }
    const g = this.generation, token = ++this.speechGeneration;
    if (options.interruptible === false) this.set({ phase: 'speaking' });
    await this.ports.stopSpeech(); await this.endStopListener(); await this.silenceInput();
    if (token !== this.speechGeneration || !this.ports.allowed() || g !== this.generation) return false;
    const result = await this.ports.speak(text, language, () => {
      if (token !== this.speechGeneration || !this.ports.allowed()) return;
      this.set({ phase: 'speaking' });
      if (resume && options.interruptible !== false && this.valid(g)) this.listenForStop(g, token, text);
    }).catch(() => 'error' as const);
    await this.endStopListener();
    const heard = this.interruption?.token === token ? this.interruption : undefined;
    if (heard) this.interruption = undefined;
    if (token !== this.speechGeneration || !this.ports.allowed() || g !== this.generation) return false;
    const finished = result === 'done' && this.stoppedBy !== token && !heard;
    if (heard && resume && this.valid(g)) {
      // The user spoke over the answer: run their command or ask their question now, instead of listening again.
      this.set({ phase: 'hearing', transcript: heard.text });
      void (heard.command ? this.command(heard.command, heard.text) : this.question(heard.text, 'speech', heard.language)).finally(() => {
        // Nothing came of it (the same question again within a few seconds, or a command with no reply):
        // the microphone is already off, so listen again instead of staying in "hearing" for good.
        if (this.valid(g) && this.state.phase === 'hearing' && this.ports.recognitionAvailable && !this.retryTimer) {
          this.retryTimer = setTimeout(() => { this.retryTimer = undefined; if (this.valid(g)) void this.listen(g); }, 450);
        }
      });
      return false;
    }
    this.set({ phase: this.state.active ? 'paused' : 'idle', ...(result === 'error' ? { voiceError: 'tts_failed' } : {}) });
    if ((result === 'done' || result === 'error' && options.resumeOnError) && resume && this.valid(g) && this.ports.recognitionAvailable) {
      this.buzzWhenListening = true;
      this.retryTimer = setTimeout(() => { this.retryTimer = undefined; if (this.valid(g)) void this.listen(g); }, 450);
    } else if (this.valid(g) && this.ports.preview) this.set({ phase: 'unavailable' });
    return finished;
  }
  /**
   * While speaking, relevant commands and new questions can be handled immediately.
   * Spoken Stop phrases and the phone's own voice are ignored. Cancelling an SOS
   * countdown remains available. Recognition may end during a long answer and restart.
   */

  // While speaking, listens so the user can talk over the answer.
  private listenForStop(g: number, token: number, speaking: string) {
    if (!this.ports.recognitionAvailable || this.stopRequest) return;
    const request = new AbortController(); this.stopRequest = request;
    const speakingNow = () => this.valid(g) && token === this.speechGeneration && this.state.phase === 'speaking';
    const current = () => speakingNow() && this.stopRequest === request && !request.signal.aborted;
    this.stopListener = this.ports.recognition(this.language, {
      start: () => {}, error: () => {},
      result: (heard, final, confidence, spoken) => {
        if (!current() || !final || isOwnVoice(heard, speaking)) return;
        const command = detectCommand(heard);
        // "Stop" is also a cancel alias. Do not let that path interrupt an
        // ordinary answer after removing the spoken Stop feature.
        if (this.state.sos !== 'countdown' && (isStopPhrase(heard) || command === 'cancel')) return;
        // During an SOS countdown only "cancel" counts, as when listening normally.
        if (this.state.sos === 'countdown' ? command !== 'cancel' : !command && (!validTranscript(heard, confidence) || !isInterruptingQuestion(heard))) return;
        this.stoppedBy = token;
        this.interruption = { token, text: heard, command, language: spoken };
        this.ports.stopSpeech();
      },
      end: () => {
        if (!current()) return;
        // Fully retire this capture before the next one. An old abort/stop must
        // never close the microphone belonging to a later question.
        void this.endStopListener().then(() => {
          setTimeout(() => { if (speakingNow()) this.listenForStop(g, token, speaking); }, 200);
        });
      },
    }, request.signal, { duringPlayback: true }).catch(() => async () => {});
  }

  // Stops that interruption listener.
  private async endStopListener() {
    const pending = this.stopListener, request = this.stopRequest;
    this.stopListener = undefined; this.stopRequest = undefined;
    request?.abort();
    if (pending) await pending.then(release => release()).catch(() => {});
  }
  // ---------- spoken commands ----------

  /** Runs a spoken command; the phone always answers out loud, then keeps listening. */

  // ---------- voice commands ----------

  // Runs a voice command (repeat, slower, camera off, SOS, time, battery...).
  private async command(kind: Command, text = '') {
    const g = this.generation;
    if (!this.valid(g)) return;
    const copy = commandCopy[this.language];
    this.set({ transcript: '' });
    if (this.state.liveCall && (kind === 'sos' || kind === 'call')) this.endLiveVoice();
    if (kind === 'sos') { this.sosName = sosContactName(text); await this.startSos(g); return; }
    if (kind === 'call') { await this.callByName(g, callContactName(text) ?? ''); return; }
    if (kind === 'examples') { await this.say(copy.examples); return; }
    if (kind === 'slower' || kind === 'faster') {
      const changed = this.ports.changeSpeechRate?.(kind === 'slower' ? -1 : 1) ?? null;
      await this.say(changed === null ? (kind === 'slower' ? copy.slowest : copy.fastest) : copy[kind]);
      return;
    }
    // Basics answered on the phone itself, with no server or AI, so they work offline too.
    if (kind === 'time') { await this.say(timeAnswer(this.language, new Date())); return; }
    if (kind === 'date') { await this.say(dateAnswer(this.language, new Date())); return; }
    if (kind === 'battery') {
      const battery = await this.ports.batteryLevel?.().catch(() => null) ?? null;
      if (this.valid(g)) await this.say(batteryAnswer(this.language, battery));
      return;
    }
    if (kind === 'where') {
      // A GPS fix and the street name can take a few seconds; give up after 15 so the user isn't left waiting.
      const request = new AbortController(), timer = setTimeout(() => request.abort(), 15000);
      // The answer comes after 15 s at the latest, even if the lookup itself never settles.
      const place: Place = this.ports.place
        ? await new Promise<Place>(resolve => {
          request.signal.addEventListener('abort', () => resolve({ status: 'failed' }), { once: true });
          this.ports.place!(request.signal).then(resolve, () => resolve({ status: 'failed' }));
        })
        : { status: 'unavailable' };
      clearTimeout(timer);
      if (this.valid(g)) await this.say(placeAnswer(this.language, place));
      return;
    }
    if (kind === 'internet') {
      const offline = { internet: false, server: false };
      const reach = await this.ports.connectivity?.().catch(() => offline) ?? offline;
      if (!this.valid(g)) return;
      // The camera video only matters while the camera is on.
      const video = this.state.cameraPaused || !this.state.camera || this.state.transport === 'connected';
      await this.say(connectionAnswer(this.language, { ...reach, video }));
      return;
    }
    if (kind === 'narrateOn') {
      if (!this.ports.narrate) { await this.say(copy.narrationUnavailable); return; }
      if (this.state.cameraPaused || !this.state.camera) { await this.say(copy.narrationNoCamera); return; }
      if (this.state.narrating) { await this.say(copy.narrationAlreadyOn); return; }
      this.startNarration(g);
      await this.say(copy.narrationOn);
      return;
    }
    if (kind === 'narrateOff') { this.stopNarration(); await this.say(copy.narrationOff); return; }
    if (kind === 'cancel') {
      // "Cancel" only means something during an SOS countdown; otherwise just keep listening.
      if (this.state.sos !== 'countdown') { this.retry(g); return; }
      clearTimeout(this.sosTimer); this.sosTimer = undefined;
      this.set({ sos: 'off' });
      await this.say(copy.sosCancelled);
      return;
    }
    if (kind === 'repeat') {
      // Read it again: the last answer, word for word, without asking the server again.
      if (this.state.answer) await this.play(this.state.answer, true);
      else await this.say(this.state.depthMessage ?? copy.nothingToRepeat);
      return;
    }
  }

  /**
   * "Call Mom": an ordinary call, not an emergency (no alert, no flashlight). A spoken number ("call 03 123 456")
   * is called as it is; a name is looked up in the phone's contacts.
   */

  // "Call Mom": finds the contact and calls.
  private async callByName(g: number, name: string) {
    const copy = commandCopy[this.language];
    const digits = name.replace(/[\s\-().]/g, '');
    let contact: { name: string; number: string } | null;
    try {
      if (/^\+?\d{3,15}$/.test(digits)) contact = { name, number: digits };
      else {
        if (!this.ports.findContact) throw new ContactLookupError('unavailable');
        contact = await this.ports.findContact(name);
      }
    } catch (error) {
      if (this.valid(g)) await this.say(contactCopy[this.language][error instanceof ContactLookupError ? error.reason : 'readFailed']);
      return;
    }
    if (!this.valid(g)) return;
    if (!contact || !this.ports.call) { await this.say(copy.sosNameNotFound.replace('{name}', name)); return; }
    await this.say(copy.callingName.replace('{name}', contact.name));
    if (this.valid(g) && this.ports.allowed()) await this.ports.call(contact.number).catch(() => {});
  }

  /** Release the camera for the SOS flashlight: stops the camera and the stream, keeps the session and the microphone. */

  // "Camera off": releases the camera and tells the server.
  private pauseCamera(g: number) {
    if (!this.valid(g)) return;
    this.cameraGeneration++;
    const interruptedQuestion = this.state.phase === 'processing' && !!this.questionRequest;
    if (interruptedQuestion) {
      this.questionGeneration++;
      this.questionRequest?.abort(); this.questionRequest = undefined;
    }
    clearInterval(this.depthTimer); this.depthTimer = undefined;
    this.stopNarration();  // nothing to narrate without the camera
    this.publisherGeneration++;
    try { this.publisher?.stop(); } catch { /* Already closed. */ } this.publisher = undefined;
    try { this.capture?.release(); } catch { /* Already released. */ } this.capture = undefined;
    this.set({ camera: false, cameraUrl: undefined, transport: 'off', cameraPaused: true, depthState: undefined, depthMessage: undefined });
    if (this.state.id) void this.ports.cameraPaused?.(this.state.id, true).catch(() => {});
    if (interruptedQuestion) void this.say(commandCopy[this.language].cameraOffQuestion);
  }

  /** "I need help": warns out loud, waits SOS_DELAY_SECONDS for "cancel", then sends the alert and calls. */

  // ---------- SOS ----------

  // "I need help": 5-second countdown the user can cancel.
  private async startSos(g: number) {
    if (this.state.sos === 'countdown' || this.state.sos === 'sending') return;
    this.set({ sos: 'countdown' });
    await this.say(commandCopy[this.language].sosCountdown);
    // The countdown starts after the warning has been spoken, so the user really gets the full time to cancel.
    // (Read through a cast: TypeScript can't see that "cancel" may have changed the state while speaking.)
    if (!this.valid(g) || (this.state.sos as SosState) !== 'countdown') return;
    clearTimeout(this.sosTimer);
    this.sosTimer = setTimeout(() => { this.sosTimer = undefined; void this.sendSos(g); }, SOS_DELAY_SECONDS * 1000);
  }

  // Sends the SOS (POST /sos) and calls the emergency contact.
  private async sendSos(g: number) {
    if (!this.valid(g) || this.state.sos !== 'countdown') return;
    const copy = commandCopy[this.language];
    this.set({ sos: 'sending' });
    let sent = false, number: string | null = null;
    try {
      const result = await this.ports.sos?.(this.state.id!);
      if (result) { sent = true; number = result.sos_number; }
    } catch { /* Fall back to the saved number below. */ }
    if (!sent) number = await this.ports.sosNumber?.().catch(() => null) ?? null;
    // Who to call: the person named ("call Mom") first; else the emergency contact saved on the phone itself;
    // only when the phone has none, the number saved on the dashboard's Profile page.
    const named = this.sosName;
    let contact = named ? await this.ports.findContact?.(named).catch(() => null) ?? null : null;
    const namedMissing = Boolean(named && !contact);
    if (!contact) contact = await this.ports.findContact?.(null).catch(() => null) ?? null;
    if (contact) number = contact.number;
    if (!this.valid(g)) return;
    this.set({ sos: sent ? 'sent' : 'failed' });
    const canCall = Boolean(number && this.ports.call);
    const missing = namedMissing ? `${copy.sosNameNotFound.replace('{name}', named!)} ` : '';
    await this.say(missing + (sent
      ? (canCall ? (contact ? copy.sosCallingName.replace('{name}', contact.name) : copy.sosSentCalling) : copy.sosSentNoNumber)
      : (canCall ? copy.sosFailedCalling : copy.sosFailedNoNumber)));
    if (!canCall || !this.valid(g) || !this.ports.allowed()) return;
    // Flashlight on for the call, so people nearby can find the user. The torch needs the camera free,
    // so the stream stops first (the SOS frames were already kept by the alert).
    if (this.ports.torch) {
      if (!this.state.cameraPaused) this.pauseCamera(g);
      await this.ports.torch(true).catch(() => false);
    }
    await this.ports.call!(number!).catch(() => {});
  }

  // ---------- controls from the screen ----------

  // Stop button while speaking.
  stopPlayback() { this.speechGeneration++; this.ports.stopSpeech(); if (['speaking', 'greeting'].includes(this.state.phase)) this.set({ phase: this.state.active ? 'paused' : 'idle' }); }

  // App went to the background: pause.
  pause() { this.questionGeneration++; this.questionRequest?.abort(); this.stopPlayback(); void this.silenceInput(); if (this.state.active) this.set({ phase: 'paused', transcript: '' }); }

  // App came back: resume listening.
  resume() {
    const g = this.generation;
    const resume = () => {
      if (!this.valid(g) || this.state.liveCall || !['paused', 'unavailable'].includes(this.state.phase)) return;
      this.retries = 0; this.set({ error: '' });
      if (this.ports.recognitionAvailable) { this.set({ phase: 'starting' }); void this.listen(g); }
      else this.set({ phase: 'unavailable' });
    };
    // A fast language change/Resume must still wait for wake-word microphone release.
    if (this.sessionStartup) void this.sessionStartup.then(resume); else resume();
  }

  // Language changed in the app.
  changeLanguage(lang: Language) { if (lang === this.language) return; this.language = lang; this.set({ depthMessage: undefined }); this.pause(); }

  // Stop button: ends the session and releases camera and microphone.
  stop(background = false) {
    this.liveHangup?.();
    const id = this.state.id, wasActive = this.state.active;
    this.generation++; this.questionGeneration++; this.speechGeneration++; this.publisherGeneration++;
    this.request.abort(); this.questionRequest?.abort(); void this.silenceInput(); this.ports.stopSpeech();
    clearInterval(this.depthTimer); this.depthTimer = undefined;
    this.stopNarration();
    clearTimeout(this.sosTimer); this.sosTimer = undefined;
    this.stopBattery?.(); this.stopBattery = undefined; this.pendingWarnings = [];

    void this.endStopListener();
    try { this.publisher?.stop(); } catch { /* Continue every independent cleanup. */ } this.publisher = undefined;
    try { this.capture?.release(); } catch { /* Native resource may already be released. */ } this.capture = undefined;
    this.ports.keepAwake(false);
    this.set({ ...initial, id, startedAt: this.state.startedAt, answer: undefined, cameraUrl: undefined, depthState: undefined, depthMessage: undefined, phase: background ? 'paused' : 'idle' });
    if (wasActive && id && this.ports.streamingAvailable) void this.ports.register('stop', id).catch(() => {});
  }

  // Screen closed: stop and forget listeners.
  dispose() { this.stop(); this.listeners.clear(); }
}
