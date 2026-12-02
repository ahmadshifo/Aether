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
import { Platform } from 'react-native';

const events = () => ({ start: jest.fn(), speechStart: jest.fn(), end: jest.fn(), error: jest.fn(), result: jest.fn() });
beforeEach(() => { jest.clearAllMocks(); });
afterEach(() => { jest.restoreAllMocks(); });

test('questions use device recognition without a fallback notice; old builds still fall back for speaking', async () => {
  const notice = jest.fn(), voice = new LocalVoice('http://localhost:8002', notice, jest.fn(), null);
  const signal = new AbortController().signal;
  await voice.recognize('ar', events(), signal);
  expect(recognize).toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  expect(await voice.speak('مرحبا', 'ar', 1, jest.fn(), signal)).toBeNull();
  expect(notice).toHaveBeenCalledWith('ar');
  expect(nativeFetch).not.toHaveBeenCalled();
});

test('Android: when the laptop voice is offline the phone recognizer takes over with a notice; a stopped request never starts it', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const notice = jest.fn(), audio: any = { prepare: jest.fn(async () => true), stopCapture: jest.fn(async () => {}) };
  (nativeFetch as jest.Mock).mockRejectedValue(Error('offline'));
  const voice = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
  await voice.recognize('fr', events(), new AbortController().signal);
  expect(nativeFetch).toHaveBeenCalled();  // the laptop (Azure, then Whisper) is tried first
  expect(recognize).toHaveBeenCalledTimes(1);
  expect(notice).toHaveBeenCalledWith('fr');
  const aborted = new AbortController(); aborted.abort();
  const second = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
  await second.recognize('fr', events(), aborted.signal);
  expect(recognize).toHaveBeenCalledTimes(1);
});

test('local WAV is played from memory and abort stops playback', async () => {
  let start: (value: unknown) => void = () => {}, finish: (value: string) => void = () => {};
  let played: () => void = () => {};
  const playbackStarted = new Promise<void>(resolve => { played = resolve; });
  const audio: any = { addListener: jest.fn((name, fn) => { start = fn; return { remove: jest.fn() }; }),
    stopPlayback: jest.fn(async () => { finish('cancelled'); }),
    play: jest.fn((wav, rate, id) => new Promise(resolve => { finish = resolve; start({ playback_id: id }); played(); })) };
  const wav = wav16([new Uint8Array(3200)]);
  (nativeFetch as jest.Mock).mockResolvedValue(new Response(wav, { headers: { 'content-type': 'audio/wav' } }));
  const voice = new LocalVoice('http://localhost:8002', jest.fn(), jest.fn(), audio);
  const signal = new AbortController(), started = jest.fn();
  const pending = voice.speak('hello', 'en', .8, started, signal.signal);
  try {
    await playbackStarted;
    expect(audio.play).toHaveBeenCalledWith(encode64(wav), .8, expect.any(String));
    expect(started).toHaveBeenCalledTimes(1);
  } finally { signal.abort(); }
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
// Local capture and local speech-to-text now serve talking over an answer (barge-in).
test.each(languagePairs)('barge-in: interface %s recognizes spoken %s and ignores stale capture events', async (uiLanguage, spokenLanguage) => {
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
  const stop = await voice.recognize(uiLanguage, heard, new AbortController().signal, { duringPlayback: true });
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
  expect(url).toBe(`http://localhost:8002/api/v1/voice/stt?lang=${uiLanguage}`);  // the app's language: one Whisper pass
  expect(options.headers['Content-Type']).toBe('audio/wav');
  expect(options.body).toBeInstanceOf(ArrayBuffer);
  expect(heard.result).toHaveBeenCalledWith(utterances[spokenLanguage], true, undefined, spokenLanguage);  // whisper reports the spoken language
  expect(heard.speechStart).toHaveBeenCalledTimes(1);
  expect(heard.end).toHaveBeenCalledTimes(1);
  expect(listeners.size).toBe(0);
  await stop();
  expect(audio.stopCapture).toHaveBeenCalledTimes(1);
});

test('iPhone: the question goes to the laptop speech-to-text in the app language, and its reply is used as is', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const listeners = new Map<string, (value: unknown) => void>();
  let captureId = '';
  const audio: any = {
    prepare: jest.fn(async () => true),
    startCapture: jest.fn(async id => { captureId = id; }), stopCapture: jest.fn(async () => {}),
    addListener: (name, fn) => { listeners.set(name, fn); return { remove: () => listeners.delete(name) }; },
  };
  (nativeFetch as jest.Mock).mockImplementation(async url => new Response(JSON.stringify(
    String(url).endsWith('health') ? { status: 'ready' } : { text: 'شو في قدامي؟', lang: 'ar' }),
    { headers: { 'content-type': 'application/json' } }));
  const voice = new LocalVoice('http://localhost:8002', jest.fn(), jest.fn(), audio), heard = events();
  const stop = await voice.recognize('en', heard, new AbortController().signal);
  expect(recognize).not.toHaveBeenCalled();  // not Apple's one-language recognizer
  const pcm = encode64(new Uint8Array(3200));
  for (let i = 0; i < 4; i++) listeners.get('audio')!({ pcm, rms: .1, capture_id: captureId });
  for (let i = 0; i < 9; i++) listeners.get('audio')!({ pcm, rms: 0, capture_id: captureId });
  for (let i = 0; i < 40; i++) await Promise.resolve();
  expect((nativeFetch as jest.Mock).mock.calls[1][0]).toBe('http://localhost:8002/api/v1/voice/stt?lang=en');
  expect(heard.result).toHaveBeenCalledWith('شو في قدامي؟', true, undefined, 'ar');
  await stop();
});

test('iPhone: when the laptop voice is offline, the phone recognizer still hears the question', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const audio: any = { prepare: jest.fn(async () => true), stopCapture: jest.fn(async () => {}) };
  (nativeFetch as jest.Mock).mockRejectedValue(Error('offline'));
  const notice = jest.fn(), voice = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
  await voice.recognize('en', events(), new AbortController().signal);
  expect(recognize).toHaveBeenCalledTimes(1);
  expect(jest.mocked(recognize).mock.calls[0][3]).toMatchObject({ phrases: expect.arrayContaining(['narration']) });
  expect(notice).toHaveBeenCalledWith('en');
  // For the next minute it goes straight to the phone recognizer without waiting on the laptop.
  (nativeFetch as jest.Mock).mockClear();
  await voice.recognize('en', events(), new AbortController().signal);
  expect(nativeFetch).not.toHaveBeenCalled();
  expect(recognize).toHaveBeenCalledTimes(2);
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

test.each([true])('capture with no PCM cannot silently hang (duringPlayback=%s)', async duringPlayback => {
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

test('Android starts speaking after its first sentence and plays the rest straight after', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const played: string[] = [], bodies: string[] = [];
  const audio: any = {
    addListener: jest.fn((name, fn) => ({ remove: jest.fn(), fn })),
    stopPlayback: jest.fn(async () => {}),
    play: jest.fn(async (wav: string) => { played.push(wav); return 'done'; }),
  };
  (nativeFetch as jest.Mock).mockImplementation(async (url, options) => {
    bodies.push(JSON.parse(options.body).text);
    return new Response(wav16([new Uint8Array(bodies.length * 2)]), { headers: { 'content-type': 'audio/wav' } });
  });
  const voice = new LocalVoice('http://localhost:8002', jest.fn(), jest.fn(), audio);
  const text = 'There is a closed door about two meters ahead. A chair is on your left and a table is behind it.';
  expect(await voice.speak(text, 'en', 1, jest.fn(), new AbortController().signal)).toBe('done');
  expect(bodies).toEqual(['There is a closed door about two meters ahead.', 'A chair is on your left and a table is behind it.']);
  expect(played).toHaveLength(2);
});

test.each(['en', 'ar', 'fr'] as const)('iOS plays a complete %s answer without a second native handoff', async language => {
  jest.replaceProperty(Platform, 'OS', 'ios');
  const text = {
    en: 'There is a closed door about two meters ahead. A chair is on your left and a table is behind it.',
    ar: 'يوجد باب مغلق أمامك على بعد مترين. يوجد كرسي على يسارك وطاولة خلفه.',
    fr: 'Une porte fermée se trouve à deux mètres. Une chaise est à gauche et une table est derrière.',
  }[language];
  const wav = wav16([new Uint8Array(3200)]), listeners = new Map();
  const started = jest.fn(), notice = jest.fn();
  const audio: any = {
    addListener: (name, fn) => { listeners.set(name, fn); return { remove: () => listeners.delete(name) }; },
    stopPlayback: jest.fn(async () => {}),
    play: jest.fn(async (_wav, _rate, id) => { listeners.get('playbackStarted')({ playback_id: id }); return 'done'; }),
  };
  (nativeFetch as jest.Mock).mockImplementation(async () => new Response(wav, { headers: { 'content-type': 'audio/wav' } }));
  const voice = new LocalVoice('http://localhost:8002', notice, jest.fn(), audio);
  expect(await voice.speak(text, language, 1, started, new AbortController().signal)).toBe('done');
  expect(nativeFetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse((nativeFetch as jest.Mock).mock.calls[0][1].body)).toEqual({ text, lang: language });
  expect(audio.play).toHaveBeenCalledTimes(1);
  expect(audio.play).toHaveBeenCalledWith(encode64(wav), 1, expect.any(String));
  expect(started).toHaveBeenCalledTimes(1);
  expect(notice).not.toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});

test('a short answer is spoken in one piece', async () => {
  const bodies: string[] = [];
  const audio: any = { addListener: jest.fn(() => ({ remove: jest.fn() })), stopPlayback: jest.fn(async () => {}),
    play: jest.fn(async () => 'done') };
  (nativeFetch as jest.Mock).mockImplementation(async (url, options) => {
    bodies.push(JSON.parse(options.body).text);
    return new Response(wav16([new Uint8Array(2)]), { headers: { 'content-type': 'audio/wav' } });
  });
  const voice = new LocalVoice('http://localhost:8002', jest.fn(), jest.fn(), audio);
  expect(await voice.speak('A door. Ahead.', 'en', 1, jest.fn(), new AbortController().signal)).toBe('done');
  expect(bodies).toEqual(['A door. Ahead.']);
});
