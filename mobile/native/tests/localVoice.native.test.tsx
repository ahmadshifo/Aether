jest.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
jest.mock('../src/platform/network', () => ({ nativeFetch: jest.fn() }));
jest.mock('../src/voice/recognition', () => ({ prepareRecognition: jest.fn(), recognize: jest.fn(async () => jest.fn()) }));
jest.mock('../src/platform/permissions', () => ({ duringPermission: (fn: () => unknown) => fn() }));
import { LocalVoice } from '../src/voice/localVoice';
import { recognize } from '../src/voice/recognition';
import { nativeFetch } from '../src/platform/network';
import { encode64, wav16 } from '../src/voice/pcm';
import { SpeechOwner } from '../src/voice/speech';
import * as Speech from 'expo-speech';

const events = () => ({ start: jest.fn(), speechStart: jest.fn(), end: jest.fn(), error: jest.fn(), result: jest.fn() });
beforeEach(() => { jest.clearAllMocks(); });

test('old builds clearly fall back to device recognition', async () => {
  const notice = jest.fn(), voice = new LocalVoice('http://localhost:8002', notice, jest.fn(), null);
  const signal = new AbortController().signal;
  await voice.recognize('ar', events(), signal);
  expect(notice).toHaveBeenCalledWith('ar');
  expect(recognize).toHaveBeenCalled();
  expect(await voice.speak('مرحبا', 'ar', 1, jest.fn(), signal)).toBeNull();
  expect(nativeFetch).not.toHaveBeenCalled();
});

test('unreachable service falls back and a stopped request never starts device recognition', async () => {
  const notice = jest.fn(), audio: any = { prepare: jest.fn(async () => true), stopCapture: jest.fn(async () => {}) };
  (nativeFetch as jest.Mock).mockRejectedValue(Error('offline'));
  const voice = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
  await voice.recognize('fr', events(), new AbortController().signal);
  expect(recognize).toHaveBeenCalledTimes(1);
  const aborted = new AbortController(); aborted.abort();
  const second = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
  await second.recognize('fr', events(), aborted.signal);
  expect(recognize).toHaveBeenCalledTimes(1);
});

test('local WAV is played from memory and abort stops playback', async () => {
  let start: (value: unknown) => void = () => {}, finish: (value: string) => void = () => {};
  const audio: any = { addListener: jest.fn((name, fn) => { start = fn; return { remove: jest.fn() }; }),
    stopPlayback: jest.fn(async () => { finish('cancelled'); }),
    play: jest.fn((wav, rate, id) => new Promise(resolve => { finish = resolve; start({ playback_id: id }); })) };
  const wav = wav16([new Uint8Array(3200)]);
  (nativeFetch as jest.Mock).mockResolvedValue(new Response(wav, { headers: { 'content-type': 'audio/wav' } }));
  const voice = new LocalVoice('http://localhost:8002', jest.fn(), jest.fn(), audio);
  const signal = new AbortController(), started = jest.fn();
  const pending = voice.speak('hello', 'en', .8, started, signal.signal);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(audio.play).toHaveBeenCalledWith(encode64(wav), .8, expect.any(String));
  expect(started).toHaveBeenCalledTimes(1);
  signal.abort();
  expect(await pending).toBe('cancelled');
  expect(audio.stopPlayback).toHaveBeenCalled();
});

test('a stalled greeting falls back to device speech and releases the session to listen', async () => {
  jest.useFakeTimers();
  try {
    const audio: any = { addListener: () => ({ remove: jest.fn() }),
      play: jest.fn(() => new Promise(() => {})), stopPlayback: jest.fn(async () => {}) };
    (nativeFetch as jest.Mock).mockResolvedValue(new Response(wav16([new Uint8Array(96000)]),
      { headers: { 'content-type': 'audio/wav' } }));
    const notice = jest.fn(), local = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
    const owner = new SpeechOwner(local); owner.rate = 1;
    const result = owner.speak('Session opened.', 'en', jest.fn());
    await jest.advanceTimersByTimeAsync(0);
    expect(audio.play).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(11000);
    expect(await result).toBe('done');
    expect(notice).toHaveBeenCalledWith('en');
    expect(Speech.speak).toHaveBeenCalledWith('Session opened.', expect.objectContaining({ language: 'en-US' }));
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});

const utterances = { en: 'Where is the door?', ar: 'أين الباب؟', fr: 'Où est la porte ?' };
const languagePairs = (['en', 'ar', 'fr'] as const).flatMap(ui =>
  (['en', 'ar', 'fr'] as const).map(spoken => [ui, spoken] as const));
test.each(languagePairs)('interface %s recognizes spoken %s and ignores stale capture events', async (uiLanguage, spokenLanguage) => {
  const listeners = new Map<string, (value: unknown) => void>();
  let captureId = '';
  const audio: any = {
    prepare: jest.fn(async () => true),
    startCapture: jest.fn(async id => { captureId = id; }), stopCapture: jest.fn(async () => {}),
    addListener: (name, fn) => { listeners.set(name, fn); return { remove: () => listeners.delete(name) }; },
  };
  (nativeFetch as jest.Mock).mockImplementation(async url => new Response(JSON.stringify(
    String(url).endsWith('health') ? { status: 'ready' } : { text: utterances[spokenLanguage], lang: spokenLanguage }),
    { headers: { 'content-type': 'application/json' } }));
  const voice = new LocalVoice('http://localhost:8002', jest.fn(), jest.fn(), audio), heard = events();
  const stop = await voice.recognize(uiLanguage, heard, new AbortController().signal);
  const emit = listeners.get('audio')!;
  const pcm = encode64(new Uint8Array(3200));
  for (let i = 0; i < 160; i++) emit({ pcm, rms: .1, capture_id: 'old' });
  expect(nativeFetch).toHaveBeenCalledTimes(1);
  expect(heard.speechStart).not.toHaveBeenCalled();
  for (let i = 0; i < 4; i++) emit({ pcm, rms: .1, capture_id: captureId });
  // Claim the question while the person is speaking, before silence/STT. This
  // prevents an automatic depth warning from discarding the active recording.
  expect(heard.speechStart).toHaveBeenCalledTimes(1);
  expect(heard.result).not.toHaveBeenCalled();
  expect(nativeFetch).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 11; i++) emit({ pcm, rms: 0, capture_id: captureId });
  for (let i = 0; i < 40; i++) await Promise.resolve();
  expect(nativeFetch).toHaveBeenCalledTimes(2);
  const [url, options] = (nativeFetch as jest.Mock).mock.calls[1];
  expect(url).toBe('http://localhost:8002/api/v1/voice/stt?lang=auto');
  expect(options.headers['Content-Type']).toBe('audio/wav');
  expect(options.body).toBeInstanceOf(ArrayBuffer);
  expect(heard.result).toHaveBeenCalledWith(utterances[spokenLanguage], true);
  expect(heard.speechStart).toHaveBeenCalledTimes(1);
  expect(heard.end).toHaveBeenCalledTimes(1);
  expect(listeners.size).toBe(0);
  await stop();
  expect(audio.stopCapture).toHaveBeenCalledTimes(1);
});

test('an unavailable barge-in service never starts system dictation over playback', async () => {
  const audio: any = { prepare: jest.fn(async () => true), stopCapture: jest.fn(async () => {}) };
  (nativeFetch as jest.Mock).mockRejectedValue(Error('offline'));
  const notice = jest.fn(), heard = events();
  const voice = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
  const stop = await voice.recognize('en', heard, new AbortController().signal, { duringPlayback: true });
  expect(recognize).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  await stop();
});

test('stopping while the WAV body arrives prevents delayed playback', async () => {
  let finishBody: (value: ArrayBuffer) => void = () => {};
  const body = new Promise<ArrayBuffer>(resolve => { finishBody = resolve; });
  const audio: any = { play: jest.fn(), stopPlayback: jest.fn(async () => {}), addListener: jest.fn() };
  (nativeFetch as jest.Mock).mockResolvedValue({ ok: true, status: 200,
    headers: new Headers({ 'content-type': 'audio/wav' }), arrayBuffer: () => body });
  const voice = new LocalVoice('http://localhost:8002', jest.fn(), jest.fn(), audio);
  const controller = new AbortController();
  const playing = voice.speak('hello', 'en', 1, jest.fn(), controller.signal);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  controller.abort();
  finishBody(new Uint8Array([82, 73, 70, 70]).buffer);
  expect(await playing).toBe('cancelled');
  expect(audio.play).not.toHaveBeenCalled();
});

test.each([false, true])('capture with no PCM cannot silently hang (duringPlayback=%s)', async duringPlayback => {
  jest.useFakeTimers();
  try {
    const audio: any = { prepare: jest.fn(async () => true), startCapture: jest.fn(async () => {}),
      stopCapture: jest.fn(async () => {}), addListener: () => ({ remove: jest.fn() }) };
    (nativeFetch as jest.Mock).mockResolvedValue(new Response('{}'));
    const notice = jest.fn(), heard = events();
    const voice = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
    const stop = await voice.recognize('en', heard, new AbortController().signal, { duringPlayback });
    await jest.advanceTimersByTimeAsync(4999);
    expect(recognize).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(audio.stopCapture).toHaveBeenCalledTimes(1);
    if (duringPlayback) {
      expect(heard.error).toHaveBeenCalledWith('audio-capture');
      expect(recognize).not.toHaveBeenCalled();
    } else {
      expect(notice).toHaveBeenCalledWith('en');
      expect(recognize).toHaveBeenCalledTimes(1);
    }
    await stop();
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});
