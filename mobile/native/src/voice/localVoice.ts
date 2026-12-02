import { requireOptionalNativeModule } from 'expo-modules-core';
import { PermissionsAndroid, Platform } from 'react-native';
import type { Language } from '../shared/types';
import type { RecognitionEvents } from '../session/controller';
import { boundedFetch } from '../platform/config';
import { nativeFetch } from '../platform/network';
import { duringPermission } from '../platform/permissions';
import { prepareRecognition, recognize } from './recognition';
import { decode64, UtteranceBuffer } from './pcm';
import { playWav } from './playback';

// ---------- native audio module ----------

// A native listener handle.
type Subscription = { remove(): void };

// The phone's own audio module (modules/aether-audio): record and play WAV.
interface MemoryAudio {
  routeSpeaker?(enabled: boolean): Promise<void>;
  prepare(): Promise<boolean>;
  startCapture(captureId: string): Promise<void>;
  stopCapture(): Promise<void>;
  play(wav: string, rate: number, playbackId: string): Promise<'done' | 'cancelled'>;
  stopPlayback(): Promise<void>;
  addListener(name: string, listener: (event: { pcm: string; rms: number; capture_id?: string; playback_id?: string }) => void): Subscription;
}

// The audio module, or null in Expo Go.
export const memoryAudio = requireOptionalNativeModule<MemoryAudio>('AetherAudio');

// Rare words the phone's recognizer should expect ("narration" was heard as "variation").
const HINT_WORDS = ['Aether', 'narration', 'start narration', 'stop narration'];

// The "local voice unavailable" notice in each language.
export const localVoiceCopy = {
  en: 'Local voice is unavailable. Using your phone’s voice; you may need to repeat your question.',
  ar: 'الصوت المحلي غير متاح. نستخدم صوت الهاتف؛ قد تحتاج إلى إعادة السؤال.',
  fr: 'La voix locale est indisponible. La voix du téléphone est utilisée ; répétez votre question si nécessaire.',
};

/** Split an answer after its first sentence when both parts are long enough to be worth it. */

// ---------- laptop voice ----------

// Splits a long answer after its first sentence so speaking starts sooner. Used by speak().
export function splitForSpeech(text: string): [string, string?] {
  const match = /^(.{20,}?[.!?؟。])\s+(\S.{15,})$/su.exec(text.trim());
  return match ? [match[1], match[2]] : [text];
}

// Speaks and listens with the laptop voice model (/api/v1/voice), falling back to the phone's voice. Used by Account.tsx.
export class LocalVoice {
  private unavailableUntil = 0;
  private deviceOfflineUntil = 0;
  private announced = false;
  constructor(private origin: string, private fallbackNotice: (language: Language) => void,
    private unauthorized: () => void, private audio = memoryAudio, private onRestored?: () => void) {}

  // True when the native audio module exists.
  get available() { return !!this.audio; }

  // Switches to the phone's voice for 60 s and shows the notice once.
  private fallback(language: Language) {
    if (this.unavailableUntil <= Date.now()) this.unavailableUntil = Date.now() + 60000;
    if (!this.announced) { this.announced = true; this.fallbackNotice(language); }
  }

  // The laptop voice works again: hide the notice.
  private restored() { if (this.announced) this.onRestored?.(); this.announced = false; }

  // Calls /api/v1/voice/<path> on the backend.
  private async request(path: string, options: RequestInit, ms: number) {
    const result = await boundedFetch(`${this.origin}/api/v1/voice/${path}`, { credentials: 'include', ...options }, ms, nativeFetch);
    if (result.status === 401) this.unauthorized();
    if (!result.ok) throw Error('voice_unavailable');
    return result;
  }

  // Asks for microphone permission.
  prepare = async (signal: AbortSignal) => {
    if (!this.audio) return prepareRecognition(signal);
    const granted = await duringPermission(async () => {
      if (Platform.OS === 'android') {
        const mic = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO;
        if (await PermissionsAndroid.check(mic)) return true;
        return await PermissionsAndroid.request(mic) === PermissionsAndroid.RESULTS.GRANTED;
      }
      return this.audio!.prepare();
    }, signal);
    if (!signal.aborted && !granted) throw Error('recognition_denied');
  };

  // Stops speaking.
  stopPlayback = async () => { await this.audio?.stopPlayback().catch(() => {}); };

  // Gets the WAV from the laptop voice and plays it; null means use the phone voice.
  speak = async (text: string, language: Language, rate: number, onStart: () => void, signal: AbortSignal): Promise<'done' | 'cancelled' | null> => {
    if (signal.aborted) return 'cancelled';
    if (!this.audio || Date.now() < this.unavailableUntil) { this.fallback(language); return null; }
    let subscription: Subscription | undefined;
    const audio = this.audio;
    const synthesize = async (part: string) => {
      const response = await this.request('tts', { method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: part, lang: language }) }, 30000);
      const wav = new Uint8Array(await response.arrayBuffer());
      if (wav.length > 16 * 1024 * 1024 || !response.headers.get('content-type')?.includes('audio/wav')) throw Error('invalid_audio');
      return wav;
    };
    try {
      // iOS can stall when its duplex graph hands off between sentence clips
      // while barge-in capture is restarting. The server already joins its own
      // synthesis chunks, so keep one native playback for the complete answer.
      // Android retains first-sentence playback while the rest is synthesized.
      const [first, rest] = Platform.OS === 'ios' ? [text] : splitForSpeech(text);
      const firstWav = await synthesize(first);
      if (signal.aborted) return 'cancelled';
      const restWav = rest ? synthesize(rest) : undefined;
      restWav?.catch(() => {}); // awaited below; avoid an unhandled rejection while the first part plays
      let started = false, result: 'done' | 'cancelled' = 'done';
      for (const next of [Promise.resolve(firstWav), restWav]) {
        if (!next) continue;
        const wav = await next;
        if (signal.aborted) return 'cancelled';
        const playbackId = `${Date.now()}-${Math.random()}`;
        if (__DEV__) console.info('Aether voice: WAV ready', { bytes: wav.length, rate, t: Date.now() });
        subscription?.remove();
        subscription = audio.addListener('playbackStarted', event => { if (event.playback_id === playbackId && !signal.aborted && !started) {
          started = true;
          if (__DEV__) console.info(`Aether voice: native playback started (t=${Date.now()})`);
          onStart();
        } });
        result = await playWav(audio, wav, rate, playbackId, signal);
        if (__DEV__) console.info('Aether voice: native playback completed', result);
        if (signal.aborted || result === 'cancelled') return 'cancelled';
      }
      this.restored();
      return result;
    } catch (error) {
      // Stopping the session cancels a download in progress: that is not the local voice failing.
      if (signal.aborted) return 'cancelled';
      if (__DEV__) console.warn('Aether voice: playback failed', error instanceof Error ? error.message : 'native error');
      this.fallback(language); return null;
    } finally {
      subscription?.remove();
    }
  };

  // Listens for a question (Android: phone recognizer; iPhone: laptop model) or for talk-over during an answer.
  recognize = async (language: Language, events: RecognitionEvents, signal: AbortSignal, options: { duringPlayback?: boolean } = {}): Promise<() => Promise<void>> => {
    const device = () => recognize(language, { ...events, error: code => {
      if (code === 'network' || code === 'server') this.deviceOfflineUntil = Date.now() + 60000;
      events.error(code);
    } }, signal, { onDevice: Date.now() < this.deviceOfflineUntil, autoLanguage: true, phrases: HINT_WORDS });
    // Questions are recorded here and sent to the laptop (stt below), which asks Azure speech-to-text first
    // (Lebanese Arabic ar-LB, English, French; about 0.5-1 s) and its Whisper model if Azure fails (chosen
    // 2026-12-02 for better Lebanese Arabic). If the laptop voice is unreachable, the phone's own recognizer
    // takes over below. Talking over an answer keeps the local capture: system dictation can replace the iOS
    // audio session and stop the answer. If local barge-in is unavailable, leave playback alone; the Stop
    // button works. Speaking uses the laptop voice service too (Azure voice first, above).
    if (!this.audio || Date.now() < this.unavailableUntil) {
      if (options.duringPlayback || signal.aborted) return async () => {};
      return device();
    }
    try {
      await this.request('health', { signal }, 3000);
      await this.prepare(signal);
    } catch {
      if (signal.aborted) return async () => {};
      if (options.duringPlayback) return async () => {};
      this.fallback(language); return device();
    }
    if (signal.aborted) return async () => {};
    // Keep healthy capture open through silence; the buffer bounds retained audio.
    const audio = this.audio, buffer = new UtteranceBuffer();
    const captureId = `${Date.now()}-${Math.random()}`;
    const pending = new AbortController();
    let stopped = false, processing = false, speechStarted = false, fallbackStop: (() => Promise<void>) | undefined;
    let diagnostic: ReturnType<typeof setTimeout> | undefined;
    let chunks = 0, peak = 0;
    const subscriptions: Subscription[] = [];
    let releasing: Promise<void> | undefined;
    const release = () => releasing ??= (async () => {
      clearTimeout(diagnostic); subscriptions.splice(0).forEach(item => item.remove()); buffer.clear();
      await audio.stopCapture().catch(() => {});
    })();
    let stopPromise: Promise<void> | undefined;
    const stop = () => stopPromise ??= (async () => {
      stopped = true; pending.abort(); signal.removeEventListener('abort', abort);
      await release(); await fallbackStop?.();
    })();
    const abort = () => { void stop(); };
    signal.addEventListener('abort', abort, { once: true });
    const fail = async () => {
      if (stopped || signal.aborted) return;
      processing = true; await release();
      if (stopped || signal.aborted) return;
      if (options.duringPlayback) { events.error('audio-capture'); return; }
      this.fallback(language);
      try { fallbackStop = await device(); if (stopped) await fallbackStop(); }
      catch { if (!stopped) events.error('audio-capture'); }
    };
    subscriptions.push(audio.addListener('captureError', event => { if (event.capture_id === captureId && !processing) void fail(); }));
    subscriptions.push(audio.addListener('audio', event => {
      if (event.capture_id !== captureId || stopped || processing || signal.aborted) return;
      chunks++; peak = Math.max(peak, event.rms);
      let wav: Uint8Array | null;
      try { wav = buffer.push(decode64(event.pcm), event.rms); } catch { void fail(); return; }
      if (!speechStarted && (buffer.hasSpeech || wav)) {
        speechStarted = true;
        events.speechStart?.();
      }
      if (!wav) return;
      processing = true;
      // Stopwatch (development builds only): when the user stopped talking and when the words came back.
      if (__DEV__) console.info(`Aether timing: you stopped talking (t=${Date.now()})`);
      void (async () => {
        await release();
        if (stopped) return;
        // The app's language is sent: Whisper then runs once (about 2 s) instead of guessing the
        // language first (lang=auto ran it twice, about 6 s). Switch EN / ع / FR to change it.
        const response = await this.request(`stt?lang=${language}`, { method: 'POST', signal: pending.signal,
          headers: { 'Content-Type': 'audio/wav' }, body: wav!.buffer as ArrayBuffer }, 60000);
        const result = await response.json();
        if (__DEV__) console.info(`Aether timing: words back from speech-to-text (t=${Date.now()})`);
        if (stopped || signal.aborted) return;
        if (!['en', 'ar', 'fr'].includes(result.lang) || typeof result.text !== 'string') throw Error('invalid_transcript');
        this.restored();
        // The answer comes back in the language Whisper heard (the app's language).
        if (result.text.trim()) events.result(result.text, true, undefined, result.lang);
        if (!stopped && !signal.aborted) events.end();
      })().catch(() => { if (!stopped) void fail(); });
    }));
    try {
      await audio.startCapture(captureId);
      if (stopped || signal.aborted) { await audio.stopCapture(); return stop; }
      if (__DEV__) console.info('Aether voice: capture started', { duringPlayback: !!options.duringPlayback });
      diagnostic = setTimeout(() => {
        if (__DEV__) console.info('Aether voice: capture levels', { chunks, peak });
        // A stopped native engine can accept startCapture but deliver no PCM.
        // Silence still produces chunks, so only missing callbacks trigger this.
        if (!chunks && !processing && !stopped) void fail();
      }, 5000);
      events.start();
    } catch (error) {
      if (__DEV__) console.warn('Aether voice: capture start failed', error instanceof Error ? error.message : 'native error');
      await fail();
    }
    return stop;
  };
}
