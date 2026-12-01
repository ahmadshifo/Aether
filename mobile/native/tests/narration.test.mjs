// Live narration: "start narration" / "stop narration" (EN/AR/FR) and the loop that says what is new ahead,
// only while Aether is just listening, stopping on the daily AI limit or after 10 minutes (no network, no real speech).
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectCommand, commandCopy } from '../src/voice/commands.ts';
import { SessionController, NARRATION_EVERY_MS, NARRATION_MAX_MS } from '../src/session/controller.ts';

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };

test('narration commands are recognised in English, Arabic and French without stealing other commands', () => {
  for (const text of ['start narration', 'Narrate', 'guide me', "tell me what's around me", 'turn on narration'])
    assert.equal(detectCommand(text), 'narrateOn', text);
  for (const text of ['stop narration', 'turn off narration', 'narration off', 'end the narration'])
    assert.equal(detectCommand(text), 'narrateOff', text);
  assert.equal(detectCommand('ابدأ الوصف'), 'narrateOn');
  assert.equal(detectCommand('دلني'), 'narrateOn');
  assert.equal(detectCommand('وقف الوصف'), 'narrateOff');
  assert.equal(detectCommand('commence la narration'), 'narrateOn');
  assert.equal(detectCommand('arrête la narration'), 'narrateOff');
  // Existing commands and questions are unchanged.
  assert.equal(detectCommand('stop'), 'cancel');
  assert.equal(detectCommand('what is in front of me'), null);
  assert.equal(detectCommand('can you narrate this sign for me please'), null);
  for (const language of ['en', 'ar', 'fr'])
    for (const key of ['narrationOn', 'narrationOff', 'narrationNoCamera', 'narrationLimit', 'narrationTimeout', 'narrationUnavailable'])
      assert.ok(commandCopy[language][key], `${language}.${key}`);
});

async function session(t, replies = [], overrides = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2026, 11, 1) });
  const spoken = [], asked = [], stopped = [], recognizers = [];
  const ports = {
    preview: false, recognitionAvailable: true, streamingAvailable: false,
    allowed: () => true, uuid: () => crypto.randomUUID(),
    camera: async () => ({ release() {} }),
    recognition: async (_, events) => { recognizers.push(events); events.start(); return async () => {}; },
    speak: async (text, lang, start) => { spoken.push(text); start(); return 'done'; },
    ask: async request => ({ question_id: request.question_id, language: request.language, answer: 'A chair.', uncertain: false, evidence_frame_ids: [] }),
    narrate: async request => { asked.push(request); return replies.shift() ?? { say: null, reason: 'same_scene' }; },
    narrationStopped: async id => { stopped.push(id); },
    stopSpeech() {}, keepAwake() {}, answer() {}, ...overrides,
  };
  const controller = new SessionController(ports);
  t.after(() => controller.dispose());
  await controller.start('en');
  await settle();
  spoken.length = 0;
  return {
    controller, spoken, asked, stopped, recognizers,
    async say(text) { recognizers.at(-1).result(text, true); await settle(); await this.advance(600); },
    async advance(ms) { t.mock.timers.tick(ms); await settle(); },
  };
}

test('start narration speaks what is new, stays quiet otherwise, and stop narration ends it', async t => {
  const h = await session(t, [{ say: 'Stairs going down ahead.', reason: 'said' }]);
  assert.equal(h.controller.getSnapshot().camera, true);
  await h.say('start narration');
  assert.equal(h.spoken.at(-1), commandCopy.en.narrationOn);
  assert.equal(h.controller.getSnapshot().narrating, true);
  await h.advance(NARRATION_EVERY_MS);
  assert.equal(h.asked.length, 1);
  assert.equal(h.asked[0].session_id, h.controller.getSnapshot().id);
  assert.equal(h.spoken.at(-1), 'Stairs going down ahead.');
  await h.advance(600);
  await h.advance(NARRATION_EVERY_MS);
  assert.equal(h.asked.length, 2);          // nothing new: nothing said
  assert.equal(h.spoken.at(-1), 'Stairs going down ahead.');
  await h.say('stop narration');
  assert.equal(h.spoken.at(-1), commandCopy.en.narrationOff);
  assert.equal(h.controller.getSnapshot().narrating, false);
  assert.deepEqual(h.stopped, [h.controller.getSnapshot().id]);
  await h.advance(NARRATION_EVERY_MS * 3);
  assert.equal(h.asked.length, 2);
});

test('narration never talks over the user while they are speaking', async t => {
  const h = await session(t, [{ say: 'A door on your left.', reason: 'said' }]);
  await h.say('start narration');
  h.recognizers.at(-1).speechStart();          // the user starts a question
  assert.equal(h.controller.getSnapshot().phase, 'hearing');
  await h.advance(NARRATION_EVERY_MS);
  assert.equal(h.asked.length, 0);
});

test('the daily AI limit stops narration and says why', async t => {
  const h = await session(t, [{ say: null, reason: 'quota' }]);
  await h.say('start narration');
  await h.advance(NARRATION_EVERY_MS);
  assert.equal(h.spoken.at(-1), commandCopy.en.narrationLimit);
  assert.equal(h.controller.getSnapshot().narrating, false);
  await h.advance(NARRATION_EVERY_MS * 3);
  assert.equal(h.asked.length, 1);
});

test('narration stops by itself after 10 minutes', async t => {
  const h = await session(t);
  await h.say('start narration');
  await h.advance(NARRATION_MAX_MS + NARRATION_EVERY_MS);
  assert.equal(h.spoken.at(-1), commandCopy.en.narrationTimeout);
  assert.equal(h.controller.getSnapshot().narrating, false);
});

test('a server without narration says so instead of starting', async t => {
  const h = await session(t, [], { narrate: undefined });
  await h.say('start narration');
  assert.equal(h.spoken.at(-1), commandCopy.en.narrationUnavailable);
  assert.notEqual(h.controller.getSnapshot().narrating, true);
});

test('ending the session ends narration', async t => {
  const h = await session(t);
  await h.say('start narration');
  const id = h.controller.getSnapshot().id;
  h.controller.stop();
  assert.deepEqual(h.stopped, [id]);
  await h.advance(NARRATION_EVERY_MS * 2);
  assert.equal(h.asked.length, 0);
});

test('"turn the narration on/off" and the misheard "the variation on" are narration commands (2026-12-02)', () => {
  for (const text of ['Turn the narration on.', 'turn on the narration', 'the variation on', 'Switch narration on'])
    assert.equal(detectCommand(text), 'narrateOn', text);
  for (const text of ['Turn the narration off.', 'the narration off', 'switch narration off'])
    assert.equal(detectCommand(text), 'narrateOff', text);
  assert.equal(detectCommand('what is the duration of this video'), null);  // a real question stays a question
});
