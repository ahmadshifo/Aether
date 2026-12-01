import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { boundedFetch } from '../src/platform/config.ts';
import { SessionController } from '../src/session/controller.ts';
import { decode64, encode64, UtteranceBuffer, wav16 } from '../src/voice/pcm.ts';

// Exercise the production class without loading Expo/React Native in Node.
// Only its platform imports are replaced; PCM, HTTP bounds and session logic run normally.
const source = readFileSync(new URL('../src/voice/localVoice.ts', import.meta.url), 'utf8')
  .replace(/^import .*;\r?$/gm, '');
const createLocalVoice = new Function('dependencies', `
const { requireOptionalNativeModule, PermissionsAndroid, Platform, boundedFetch, nativeFetch,
duringPermission, prepareRecognition, recognize, decode64, encode64, UtteranceBuffer, __DEV__ } = dependencies;
${stripTypeScriptTypes(source, { mode: 'transform' }).replace(/^export /gm, '')}
return LocalVoice;`);

const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
function clock(t) {
  let now = 0;
  const timers = new Set();
  t.mock.method(globalThis, 'setTimeout', (fn, delay = 0, ...args) => {
    const timer = { fn, due: now + delay, args }; timers.add(timer); return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => { timers.delete(timer); });
  return {
    get pending() { return timers.size; },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter(timer => timer.due <= target).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        now = next.due; timers.delete(next); next.fn(...next.args); await flush();
      }
      now = target; await flush();
    },
  };
}
function harness(t, { pendingStt = false, os = 'ios' } = {}) {
  const time = clock(t), listeners = new Map(), requests = [], notices = [], errors = [], results = [];
  const counts = { starts: 0, stops: 0, ended: 0, device: 0 };
  let captureId;
  const audio = {
    prepare: async () => true,
    startCapture: async id => { captureId = id; counts.starts++; },
    stopCapture: async () => { counts.stops++; },
    addListener: (name, fn) => {
      const group = listeners.get(name) ?? new Set(); listeners.set(name, group); group.add(fn);
      return { remove: () => { group.delete(fn); if (!group.size) listeners.delete(name); } };
    },
  };
  const LocalVoice = createLocalVoice({
    requireOptionalNativeModule: () => null, Platform: { OS: os },
    // Android's microphone permission, already granted (questions now use local capture on Android too).
    PermissionsAndroid: { PERMISSIONS: { RECORD_AUDIO: 'mic' }, RESULTS: { GRANTED: 'granted' }, check: async () => true, request: async () => 'granted' },
    boundedFetch,
    nativeFetch: async (url, options) => {
      requests.push({ url, options });
      if (url.endsWith('/health')) return Response.json({ status: 'ready' });
      if (pendingStt) return new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(Error('aborted')), { once: true });
      });
      return Response.json({ text: 'Where is the door?', lang: 'en' });
    },
    duringPermission: fn => fn(), prepareRecognition: async () => {},
    recognize: async () => { counts.device++; return async () => {}; },
    decode64, encode64, UtteranceBuffer, __DEV__: false,
  });
  const voice = new LocalVoice('https://voice.test', language => notices.push(language), () => {}, audio);
  const signal = new AbortController();
  const events = { start() {}, end: () => { counts.ended++; }, error: code => errors.push(code),
    result: (...result) => results.push(result) };
  const silence = new Uint8Array(3200), speech = new Uint8Array(3200).fill(17);
  let stop;
  t.after(async () => { signal.abort(); await stop?.(); await flush(); });
  return {
    voice, signal, events, time, requests, counts, results, notices, errors, silence, speech,
    get listenerCount() { return [...listeners.values()].reduce((sum, group) => sum + group.size, 0); },
    get stt() { return requests.filter(request => request.url.includes('/stt?')); },
    // Local capture now serves talking over an answer; questions go to the phone's recognizer.
    async start(options = {}) { stop = await voice.recognize('en', events, signal.signal, { duringPlayback: true, ...options }); return stop; },
    emit(name, value) { for (const fn of listeners.get(name) ?? []) fn(value); },
    async feed(ms, rms) {
      assert.equal(ms % 100, 0);
      for (let i = 0; i < ms / 100; i++) {
        const value = { capture_id: captureId, pcm: encode64(rms ? speech : silence), rms };
        for (const fn of listeners.get('audio') ?? []) fn(value);
        await time.advance(100);
      }
    },
  };
}

for (const duringPlayback of [true]) test(`speech beginning at 17 seconds crosses the old deadline intact (duringPlayback=${duringPlayback})`, async t => {
  const h = harness(t);
  await h.start({ duringPlayback });
  await h.feed(17000, 0);
  await h.feed(4000, .1);
  await h.feed(1100, 0);
  assert.equal(h.stt.length, 1, 'the complete late question must reach STT');
  const expected = wav16([
    ...Array(3).fill(h.silence), ...Array(40).fill(h.speech), ...Array(9).fill(h.silence),  // 0.9 s of quiet ends it
  ]);
  assert.deepEqual(new Uint8Array(h.stt[0].options.body), expected);
  assert.deepEqual(h.results, [['Where is the door?', true, undefined, 'en']]);  // whisper's detected language comes along
  assert.equal(h.counts.ended, 1);
  assert.equal(h.counts.stops, 1);
  assert.equal(h.listenerCount, 0);
  assert.equal(h.time.pending, 0);
});

test('on Android a session listens for questions through the laptop Whisper model, like iPhone', async t => {
  const h = harness(t, { os: 'android' });
  const controller = new SessionController({
    preview: false, recognitionAvailable: true, streamingAvailable: false,
    uuid: () => crypto.randomUUID(), allowed: () => true,
    camera: async () => ({ release() {} }), recognition: h.voice.recognize,
    speak: async () => 'done', stopSpeech() {}, keepAwake() {},
    publish: () => ({ start: async () => {}, stop() {} }), register: async () => {},
    ask: async request => ({ question_id: request.question_id, language: request.language,
      answer: 'The door is ahead.', uncertain: false, evidence_frame_ids: [] }),
    answer: () => {},
  });
  t.after(async () => { controller.stop(); await flush(); });
  await controller.start('en'); await flush();
  assert.equal(h.counts.device, 0, 'the phone recognizer is not used while the laptop voice works');
  assert.ok(h.counts.starts >= 1, 'the local microphone captures the question for the laptop model');
  assert.deepEqual(h.notices, []);
  controller.stop(); await flush();
});

test('continuous speech still reaches STT at its 15-second cap', async t => {
  const h = harness(t);
  await h.start(); await h.feed(14900, .1);
  assert.equal(h.stt.length, 0);
  await h.feed(100, .1);
  assert.equal(h.stt.length, 1);
  const wav = new Uint8Array(h.stt[0].options.body), view = new DataView(wav.buffer);
  assert.equal(view.getUint32(40, true), 16000 * 15 * 2);
  assert.equal(wav.length, 480044);
  assert.deepEqual(h.results, [['Where is the door?', true, undefined, 'en']]);  // whisper's detected language comes along
  assert.equal(h.time.pending, 0);
});

for (const mode of ['stop', 'abort']) test(`${mode} releases quiet capture, listeners and timers exactly once`, async t => {
  const h = harness(t), stop = await h.start();
  await h.feed(400, 0);
  if (mode === 'abort') h.signal.abort();
  else await stop();
  await stop(); await flush();
  assert.equal(h.counts.stops, 1);
  assert.equal(h.listenerCount, 0);
  assert.equal(h.time.pending, 0);
  await h.time.advance(90000);
  assert.equal(h.stt.length, 0);
  assert.equal(h.counts.device, 0);
  assert.deepEqual(h.results, []); assert.deepEqual(h.errors, []);
});

test('quiet barge-in remains active beyond 18 seconds and still releases immediately on abort', async t => {
  const h = harness(t), stop = await h.start({ duringPlayback: true });
  await h.feed(19000, 0);
  assert.equal(h.listenerCount, 2);
  assert.equal(h.counts.stops, 0);
  assert.equal(h.counts.ended, 0);
  assert.equal(h.stt.length, 0);
  h.signal.abort(); await stop();
  assert.equal(h.listenerCount, 0);
  assert.equal(h.counts.stops, 1);
  assert.equal(h.time.pending, 0);
  assert.deepEqual(h.notices, []); assert.deepEqual(h.errors, []);
});

test('abort cancels an in-flight STT request without emitting a late result or fallback', async t => {
  const h = harness(t, { pendingStt: true }), stop = await h.start();
  await h.feed(500, .1); await h.feed(1100, 0);
  assert.equal(h.stt.length, 1);
  h.signal.abort(); await stop(); await flush();
  assert.equal(h.stt[0].options.signal.aborted, true);
  assert.equal(h.counts.stops, 1);
  assert.equal(h.listenerCount, 0);
  assert.equal(h.time.pending, 0);
  assert.deepEqual(h.results, []); assert.deepEqual(h.errors, []);
  assert.equal(h.counts.device, 0);
});

for (const duringPlayback of [true]) test(`the five-second missing-PCM watchdog remains active (duringPlayback=${duringPlayback})`, async t => {
  const h = harness(t), stop = await h.start({ duringPlayback });
  await h.time.advance(4999);
  assert.equal(h.counts.stops, 0);
  await h.time.advance(1);
  assert.equal(h.counts.stops, 1);
  assert.equal(h.listenerCount, 0);
  if (duringPlayback) {
    assert.deepEqual(h.errors, ['audio-capture']); assert.equal(h.counts.device, 0);
  } else {
    assert.deepEqual(h.notices, ['en']); assert.equal(h.counts.device, 1);
  }
  await stop();
  assert.equal(h.time.pending, 0);
});

test('Android questions use the laptop speech model too (asked 2026-12-01), with no fallback notice', async t => {
  const h = harness(t, { os: 'android' });
  const stop = await h.voice.recognize('en', h.events, h.signal.signal);
  await flush();
  assert.equal(h.counts.device, 0);
  assert.equal(h.counts.starts, 1);
  assert.deepEqual(h.notices, []);
  await stop();
});

test('iPhone questions use the laptop speech model, which detects the spoken language itself', async t => {
  const h = harness(t, { os: 'ios' });
  const stop = await h.voice.recognize('en', h.events, h.signal.signal);
  await flush();
  assert.equal(h.counts.device, 0, "Apple's one-language recognizer is not used");
  assert.equal(h.counts.starts, 1, 'the local microphone capture started');
  assert.deepEqual(h.notices, []);
  await stop();
});
