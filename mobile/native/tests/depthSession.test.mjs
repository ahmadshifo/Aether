import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionController } from '../src/session/controller.ts';

const settle = () => new Promise(resolve => setImmediate(resolve));

test('a hardware-ended camera clears the preview and stops warnings until the user restarts it', async t => {
  let ended, releases = 0;
  const h = await session(t, 'en', { camera: async () => ({
    readDepth: () => ({ timestampMs: Date.now(), centerM: 1.2, nearM: 1.2 }),
    onEnded: listener => { ended = listener; }, release: () => { releases++; },
  }) });
  ended();
  await h.advance(900);
  assert.equal(h.controller.getSnapshot().cameraPaused, true);
  assert.equal(h.controller.getSnapshot().camera, false);
  assert.equal(h.controller.getSnapshot().depthState, undefined);
  assert.equal(releases, 1);
  assert.equal(h.spoken.length, 0);
});

test('an obstacle can vibrate during dictation without talking over the user', async t => {
  const buzz = [];
  const h = await session(t, 'en', { buzz: pulses => buzz.push(pulses) });
  const initial = buzz.length;
  h.partial('Please read');
  await h.range(1.5); await h.range(1.4); await h.range(1.3);
  assert.deepEqual(buzz.slice(initial), [2]);
  assert.equal(h.spoken.length, 0);
});

async function session(t, language = 'en', overrides = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2026, 1, 1) });
  const spoken = [], history = [], requests = [], recognizers = [];
  let reading = null, photos = 0;
  const picture = () => ({ timestampMs: Date.now(), centerM: 1.5, jpeg: '/9j/2Q==' });
  const camera = {
    readDepth: () => reading,
    depthSnapshot: async () => { photos++; return picture(); },
    release() {},
  };
  const ports = {
    preview: false, recognitionAvailable: true, streamingAvailable: false,
    allowed: () => true, uuid: () => crypto.randomUUID(),
    camera: async () => camera,
    recognition: async (_, events) => { recognizers.push(events); events.start(); return async () => {}; },
    speak: async (text, lang, start) => { spoken.push({ text, lang }); start(); return 'done'; },
    ask: async request => {
      requests.push(request);
      return {
        question_id: request.question_id, language: request.language,
        answer: 'The confirmed server answer.', uncertain: false, evidence_frame_ids: [],
      };
    },
    stopSpeech() {}, keepAwake() {}, answer: entry => history.push(entry), ...overrides,
  };
  const controller = new SessionController(ports);
  t.after(() => controller.dispose());
  await controller.start(language);
  assert.equal(controller.getSnapshot().phase, 'listening');
  spoken.length = 0; // The opening greeting has completed.
  return {
    controller, camera, spoken, history, requests, picture, recognizers, photos: () => photos,
    beginSpeech() { recognizers.at(-1).speechStart?.(); },
    read(value) { reading = value; },
    partial(text) { recognizers.at(-1).result(text, false); },
    async say(text, final = true) { recognizers.at(-1).result(text, final); await settle(); },
    async advance(ms) { t.mock.timers.tick(ms); await settle(); },
    async range(nearM, timestampMs = Date.now()) {
      reading = { timestampMs, nearM, centerM: nearM };
      t.mock.timers.tick(200);
      await settle();
    },
  };
}

test('local PCM activity protects a question before any transcript is available', async t => {
  const h = await session(t);
  h.beginSpeech();
  // A late native capture-start acknowledgement must not erase speech activity.
  h.recognizers.at(-1).start();
  assert.equal(h.controller.getSnapshot().phase, 'hearing');
  await h.range(1.5); await h.range(1.4);
  assert.deepEqual(h.spoken, []);
  assert.deepEqual(h.requests, []);
  await h.say('Read the sign');
  assert.equal(h.requests.length, 1);
  assert.equal(h.history.length, 1);
});

test('a nearby warning does not open concurrent dictation and listening resumes after playback', async t => {
  let calls = 0, finish;
  const h = await session(t, 'en', { speak: async (_, __, start) => {
    start();
    if (++calls === 1) return 'done';
    return new Promise(resolve => { finish = resolve; });
  } });
  const before = h.recognizers.length;
  await h.range(1.5); await h.range(1.4);
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  await h.advance(5000);
  assert.equal(h.recognizers.length, before);
  finish('done'); await settle();
  await h.advance(450);
  assert.equal(h.controller.getSnapshot().phase, 'listening');
  assert.equal(h.recognizers.length, before + 1);
  // An event from the retired pre-warning capture cannot claim the new input.
  h.recognizers[before - 1].speechStart();
  assert.equal(h.controller.getSnapshot().phase, 'listening');
});

for (const failure of ['error', 'reject']) {
  test(`a ${failure} from nearby-warning speech cannot leave recognition paused`, async t => {
    let calls = 0;
    const h = await session(t, 'en', { speak: async (_, __, start) => {
      start();
      if (++calls === 1 || calls > 2) return 'done';
      if (failure === 'reject') throw Error('audio failed');
      return 'error';
    } });
    await h.range(1.5); await h.range(1.4);
    await h.advance(450);
    assert.equal(h.controller.getSnapshot().phase, 'listening');
    await h.say('Read the sign');
    assert.equal(h.requests.length, 1);
    assert.equal(h.history.length, 1);
  });
}

test('manually pausing during a nearby warning prevents its late completion from restarting input', async t => {
  let calls = 0, finish;
  const h = await session(t, 'en', { speak: async (_, __, start) => {
    start();
    if (++calls === 1) return 'done';
    return new Promise(resolve => { finish = resolve; });
  } });
  await h.range(1.5); await h.range(1.4);
  const before = h.recognizers.length;
  h.controller.pause();
  finish('error'); await settle();
  await h.advance(1000);
  assert.equal(h.controller.getSnapshot().phase, 'paused');
  assert.equal(h.recognizers.length, before);
});

for (const [lang, question] of [
  ['en', 'How far is it?'],
  ['fr', 'À quelle distance est cet objet ?'],
  ['ar', 'كم يبعد الجسم أمامي؟'],
]) {
  test(`center-distance questions in ${lang} use a local reading without a photo, server call or History entry`, async t => {
    const h = await session(t, lang);
    h.read({ timestampMs: Date.now(), centerM: 1.5, nearM: .7 });
    await h.say(question);
    assert.equal(h.spoken.length, 1);
    assert.equal(h.spoken[0].lang, lang);
    assert.equal(h.controller.getSnapshot().depthMessage, h.spoken[0].text);
    assert.match(h.spoken[0].text, /[1١][.,٫][5٥]/);
    assert.equal(h.photos(), 0);
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.history, []);
  });
}

test('a stale reading cannot supply a spoken number', async t => {
  const h = await session(t);
  h.read({ timestampMs: Date.now() - 10_000, nearM: .5, centerM: 1.5 });
  await h.say('How far is it?');
  assert.equal(h.spoken.length, 1);
  assert.doesNotMatch(h.spoken[0].text, /1[.,]5/);
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.history, []);
});

for (const [lang, question] of [
  ['en', 'How far is the door?'], ['fr', 'À quelle distance est la porte ?'], ['ar', 'كم يبعد الباب؟'],
]) {
  test(`a named ${lang} distance sends the synchronized snapshot and saves only the server answer`, async t => {
    const h = await session(t, lang);
    h.read({ timestampMs: Date.now(), centerM: .8 });
    await h.say(question);
    assert.equal(h.photos(), 1);
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0].depth, h.picture());
    assert.equal(h.requests[0].language, lang);
    assert.equal(h.history.length, 1);
    assert.equal(h.history[0].provenance, 'server');
    assert.equal(h.history[0].answer, h.spoken.at(-1).text);
    assert.ok(!JSON.stringify(h.history[0]).includes(h.picture().jpeg));
  });
}

test('Stop during named-object capture drops the late image, speech and History', async t => {
  const h = await session(t);
  let complete;
  h.camera.depthSnapshot = () => new Promise(resolve => { complete = resolve; });
  await h.say('How far is the door?');
  assert.equal(typeof complete, 'function');
  h.controller.stop();
  complete(h.picture());
  await settle();
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.history, []);
  assert.deepEqual(h.spoken, []);
});

for (const question of ['Where are my keys?', 'Is there a chair?', 'What colour is the door?', 'وين المفاتيح؟']) {
  test(`every camera question sends the depth snapshot so the answer can say how far things are: ${question}`, async t => {
    const h = await session(t);
    h.read({ timestampMs: Date.now(), centerM: 1.5, nearM: 1.4 });   // the depth camera is measuring
    await h.say(question);
    assert.equal(h.photos(), 1);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].question, question);
    assert.deepEqual(h.requests[0].depth, h.picture());
    assert.equal(h.history[0].provenance, 'server');
  });
}

test('a named object without a reliable snapshot asks for a new view without guessing or uploading', async t => {
  const h = await session(t);
  // The camera currently has a center reading, but no aligned color image.
  h.read({ timestampMs: Date.now(), centerM: 1.25, nearM: 1.2 });
  h.camera.depthSnapshot = async () => null;
  await h.say('How far is the door?');
  assert.equal(h.spoken.length, 1);
  assert.doesNotMatch(h.spoken[0].text, /\d/);
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.history, []);
});

test('an unsupported phone can explain distance unavailability without a cloud estimate', async t => {
  const h = await session(t, 'fr', { camera: async () => ({ release() {} }) });
  assert.equal(h.controller.getSnapshot().depthState, 'unavailable');
  await h.say('À quelle distance est la porte ?');
  assert.equal(h.spoken.length, 1);
  assert.equal(h.spoken[0].lang, 'fr');
  assert.doesNotMatch(h.spoken[0].text, /\d/);
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.history, []);
});

test('a near obstacle does not speak over a partial user question or send it early', async t => {
  const h = await session(t);
  await h.say('Read the', false);
  assert.equal(h.controller.getSnapshot().phase, 'hearing');
  await h.range(1.5);
  await h.range(1.4);
  assert.deepEqual(h.spoken, []);
  assert.deepEqual(h.requests, []);
  await h.say('Read the sign');
  assert.equal(h.requests.length, 1);
  assert.equal(h.spoken[0].text, h.history[0].answer);
});

test('stale and repeated frames do not warn; sustained proximity warns once and clear frames rearm', async t => {
  const h = await session(t);
  await h.range(1.3, Date.now() - 10_000);
  const stamp = Date.now();
  await h.range(1.3, stamp);
  await h.range(1.3, stamp);
  assert.equal(h.spoken.length, 0);
  await h.range(1.3);
  assert.equal(h.spoken.length, 1);
  for (let i = 0; i < 20; i++) await h.range(1.2);
  assert.equal(h.spoken.length, 1);
  for (let i = 0; i < 3; i++) await h.range(2.5);
  await h.range(1.99);
  await h.range(1.99);
  assert.equal(h.spoken.length, 2);
  assert.deepEqual(h.history, []);
  assert.deepEqual(h.requests, []);
  assert.equal(h.photos(), 0);
});

test('crossing the threshold a second time during cooldown does not interrupt again', async t => {
  const h = await session(t);
  await h.range(2);
  await h.range(2);
  assert.equal(h.spoken.length, 0);
  await h.range(1.9);
  await h.range(1.9);
  assert.equal(h.spoken.length, 1);
  await h.advance(600); // Allow the recognizer to resume after the warning.
  for (let i = 0; i < 3; i++) await h.range(2.4);
  await h.range(1.7);
  await h.range(1.7);
  assert.equal(h.spoken.length, 1);
});

for (const action of ['pause', 'stop', 'SOS']) {
  test(`proximity does not speak during ${action} or add warning History`, async t => {
    const h = await session(t);
    await h.range(1.3);
    if (action === 'pause') h.controller.pause();
    if (action === 'stop') h.controller.stop();
    if (action === 'SOS') {
      await h.say('I need help');
      assert.equal(h.controller.getSnapshot().sos, 'countdown');
    }
    const spokenBefore = h.spoken.length;
    for (let i = 0; i < 5; i++) await h.range(1.1);
    assert.equal(h.spoken.length, spokenBefore);
    assert.deepEqual(h.history, []);
  });
}

test('turning off automatic warnings still permits an explicit distance question', async t => {
  const h = await session(t, 'en', { nearbyWarningsEnabled: () => false });
  for (let i = 0; i < 4; i++) await h.range(1.5);
  assert.equal(h.spoken.length, 0);
  await h.say('How far is it?');
  assert.equal(h.spoken.length, 1);
  assert.match(h.spoken[0].text, /1[.,]5/);
  assert.deepEqual(h.requests, []);
});

for (const [lang, question] of [['en', "What's in front of me?"], ['ar', 'شو قدامي؟'], ['fr', "Qu'est-ce qu'il y a devant moi ?"]]) {
  test(`a ${lang} scene question also sends the depth snapshot so the answer can say the distance`, async t => {
    const h = await session(t, lang);
    h.read({ timestampMs: Date.now(), centerM: 1.5, nearM: 1.4 });   // the depth camera is measuring
    await h.say(question);
    assert.equal(h.photos(), 1);
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.requests[0].depth, h.picture());
    assert.equal(h.history[0].provenance, 'server');
  });
}

test('a scene question on a phone without depth is asked exactly as before', async t => {
  const h = await session(t, 'en', { camera: async () => ({ release() {} }) });
  await h.say("What's in front of me?");
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].depth, undefined);
});

test('a scene question with a stale depth snapshot sends no depth', async t => {
  const h = await session(t);
  h.camera.depthSnapshot = async () => ({ timestampMs: Date.now() - 10_000, centerM: 1.5, jpeg: '/9j/2Q==' });
  await h.say("What's in front of me?");
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].depth, undefined);
});

test('an on-phone reading under one meter is said in centimeters', async t => {
  const h = await session(t);
  h.read({ timestampMs: Date.now(), centerM: .84, nearM: .84 });
  await h.say('How far is it?');
  assert.match(h.spoken.at(-1).text, /about 80 centimeters/);
});

test('while the depth camera is not measuring, a question is asked at once without waiting for a depth picture', async t => {
  const h = await session(t);                       // no reading: ARCore not tracking yet
  await h.say('What is in front of me?');
  assert.equal(h.photos(), 0);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].depth, undefined);
});

test('the question is sent without waiting for the History photo, which is attached once it is saved', async t => {
  let release;
  const saving = new Promise(resolve => { release = resolve; });
  const h = await session(t, 'en', { savePhoto: () => saving });
  h.camera.snapshot = async () => ({ uri: 'file:///photo.jpg', capturedAt: new Date().toISOString() });
  await h.say('What is in front of me?');
  assert.equal(h.requests.length, 1, 'asked while the photo was still being saved');
  assert.equal(h.history.length, 0);
  release({ uri: 'file:///saved.jpg', capturedAt: new Date().toISOString() });
  await settle();
  assert.equal(h.history.length, 1);
  assert.equal(h.history[0].photo.uri, 'file:///saved.jpg');
});

test('room noise with no words does not hold back a near warning for more than two seconds', async t => {
  const h = await session(t);
  h.beginSpeech(); // Background noise: the microphone hears sound but no words come.
  await h.range(1.5); await h.range(1.4);
  assert.deepEqual(h.spoken, []);
  for (let i = 0; i < 12; i++) await h.range(1.3);
  assert.equal(h.spoken.length, 1);
  assert.match(h.spoken[0].text, /Careful/);
});

test('words being spoken still keep the warning quiet', async t => {
  const h = await session(t);
  await h.say('Read the', false);
  for (let i = 0; i < 15; i++) await h.range(1.3);
  assert.deepEqual(h.spoken, []);
});

test('a warning that could not be spoken is tried again instead of being dropped', async t => {
  let calls = 0, release;
  const h = await session(t, 'en', { obstacle: () => ++calls === 1
    ? new Promise(done => { release = done; })
    : Promise.resolve('Careful: a chair ahead, about 1.3 meters away.') });
  await h.range(1.5); await h.range(1.4);
  await settle();
  assert.equal(calls, 1);
  h.beginSpeech(); // The user starts talking while the AI describes the obstacle.
  release('Careful: a door ahead, about 1.4 meters away.'); await settle();
  assert.deepEqual(h.spoken, []);
  h.recognizers.at(-1).end(); // Nothing was said after all.
  for (let i = 0; i < 25; i++) await h.range(1.3);
  assert.equal(h.spoken.length, 1);
  assert.match(h.spoken[0].text, /chair/);
});
