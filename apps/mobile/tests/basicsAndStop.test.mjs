// Speech interruption boundaries and basic answers (time, date, battery, connection).
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectCommand, isStopPhrase, isOwnVoice } from '../src/voice/commands.ts';
import { batteryAnswer, connectionAnswer, dateAnswer, placeAnswer, timeAnswer } from '../src/voice/basics.ts';
import { SessionController } from '../src/session/controller.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('former Stop phrases are distinguished from camera commands and real questions', () => {
  for (const heard of ['Stop', 'stop talking', 'وقف', 'arrête', 'OK stop']) {
    assert.equal(isStopPhrase(heard), true, heard);
  }
  for (const heard of ['What does the stop sign say?', 'stop the camera', 'A red mug on your right', 'stop the car please now']) {
    assert.equal(isStopPhrase(heard), false, heard);
  }
});

test('basics are recognised, but questions about the view stay questions', () => {
  const cases = {
    time: ['What time is it?', "what's the time", 'قديش الساعة', 'quelle heure est-il'],
    date: ['What day is it today', "what's the date", 'شو التاريخ اليوم', 'quel jour sommes-nous'],
    battery: ["What's my battery?", 'how much battery do I have', 'battery level', 'قديش البطارية', 'niveau de batterie'],
    internet: ['Am I connected?', 'is there internet', 'am I online', 'في انترنت', 'je suis connecté'],
  };
  for (const [command, sentences] of Object.entries(cases)) for (const sentence of sentences) assert.equal(detectCommand(sentence), command, sentence);
  for (const question of ['Is there a battery on the table?', 'What time does this sign say?', 'Where is the wifi router']) {
    assert.equal(detectCommand(question), null, question);
  }
});

test('basic answers in each language', () => {
  assert.equal(batteryAnswer('en', { level: 0.64, charging: false }), 'Your battery is at 64 percent.');
  assert.equal(batteryAnswer('fr', { level: 0.5, charging: true }), 'La batterie est à 50 pour cent et en charge.');
  assert.match(batteryAnswer('ar', null), /لا يمكنني/);
  assert.equal(connectionAnswer('en', { internet: true, server: true, video: true }), "You're connected to the internet and to Aether.");
  assert.match(connectionAnswer('en', { internet: false, server: false, video: false }), /no internet/);
  assert.match(connectionAnswer('en', { internet: true, server: false, video: false }), /can't reach the Aether server/);
  const now = new Date(2026, 10, 15, 15, 5);
  assert.match(timeAnswer('en', now), /^It is 3:05/);
  assert.match(dateAnswer('en', now), /Sunday.*15.*November.*2026/);
});

function harness(overrides = {}) {
  const spoken = [], asked = [], events = [];
  let stopped = 0, finishSpeech;
  const ports = {
    preview: false, recognitionAvailable: true, streamingAvailable: false, uuid: () => crypto.randomUUID(), allowed: () => true,
    ask: async r => { asked.push(r.question); return { question_id: r.question_id, language: r.language, answer: 'A closed door straight ahead, and a chair on your left.', uncertain: false, evidence_frame_ids: [] }; },
    camera: async () => ({ release: () => {} }),
    recognition: async (_, callbacks) => { events.push(callbacks); callbacks.start(); return async () => {}; },
    // The test answer keeps "speaking" until stopSpeech; everything else finishes at once.
    speak: (text, _, start) => { spoken.push(text); start(); if (!text.startsWith('A closed door')) return Promise.resolve('done'); return new Promise(resolve => { finishSpeech = resolve; }); },
    stopSpeech: () => { stopped++; finishSpeech?.('cancelled'); finishSpeech = undefined; },
    publish: () => ({ start: async () => {}, stop: () => {} }), register: async () => {}, keepAwake: () => {}, answer: () => {},
    batteryLevel: async () => ({ level: 0.42, charging: false }),
    connectivity: async () => ({ internet: false, server: false }),
    ...overrides,
  };
  const controller = new SessionController(ports);
  const listening = async () => { await settle(); await wait(600); await settle(); };
  return { controller, spoken, asked, events, listening, stopped: () => stopped };
}

test('spoken Stop and cancel aliases never interrupt an answer; the Stop speech button still works', async () => {
  const h = harness();
  await h.controller.start('en'); await h.listening();
  h.events.at(-1).result('What is in front of me', true);
  await settle(); await wait(50); await settle();
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  const stopListener = h.events.at(-1);  // started when the answer began
  stopListener.result('A closed door straight', false);  // the phone hearing itself: ignored
  await settle();
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  const stoppedBefore = h.stopped();
  for (const heard of ['Stop', 'stop talking', 'stop please', 'OK stop', 'be quiet', 'cancel', 'وقف', 'أوقف', 'توقف', 'خلص', 'إلغاء', 'arrête', 'tais toi', 'ça suffit', 'annule']) {
    stopListener.result(heard, true);
    await settle();
    assert.equal(h.controller.getSnapshot().phase, 'speaking', heard);
    assert.equal(h.stopped(), stoppedBefore, heard);
  }
  h.controller.stopPlayback(); await settle();
  assert.equal(h.controller.getSnapshot().phase, 'paused');
  assert.ok(h.stopped() > stoppedBefore);
  h.controller.stop();
});

test('time, battery and connection are answered without asking the server', async () => {
  const h = harness();
  await h.controller.start('en'); await h.listening();
  for (const sentence of ['what time is it', "what's my battery", 'am I connected']) {
    h.events.at(-1).result(sentence, true); await h.listening();
  }
  assert.deepEqual(h.asked, []);
  assert.match(h.spoken.join(' | '), /It is .*\| Your battery is at 42 percent\. \| There's no internet/);
  h.controller.stop();
});

test('what can I ask, speak slower and speak faster are commands in three languages', () => {
  for (const sentence of ['What can I ask?', 'what can you do', 'شو بقدر اسأل', "qu'est-ce que je peux demander"]) assert.equal(detectCommand(sentence), 'examples', sentence);
  for (const sentence of ['speak slower', 'Slow down', 'احكي أبطأ', 'plus lentement']) assert.equal(detectCommand(sentence), 'slower', sentence);
  for (const sentence of ['speak faster', 'talk faster please', 'أسرع', 'parle plus vite']) assert.equal(detectCommand(sentence), 'faster', sentence);
});

test('speed changes are said, the limit is said, and buzzes mark listening and a ready answer', async () => {
  let rate = 2;
  const buzzes = [];
  const h = harness({ changeSpeechRate: direction => { const next = rate + direction; if (next < 0 || next > 3) return null; rate = next; return next; }, buzz: times => buzzes.push(times) });
  await h.controller.start('en'); await h.listening();
  h.events.at(-1).result('speak faster', true); await h.listening();
  h.events.at(-1).result('speak faster', true); await h.listening();
  assert.equal(rate, 3);
  assert.match(h.spoken.at(-1), /fastest/);
  h.events.at(-1).result('what can I ask', true); await h.listening();
  assert.match(h.spoken.at(-1), /^You can ask:/);
  assert.ok(buzzes.includes(1));  // listening again after speaking
  buzzes.length = 0;
  h.events.at(-1).result('What is in front of me', true);
  await settle(); await wait(50); await settle();
  assert.deepEqual(buzzes, ['heard', 2]);  // a tiny tick at once (question understood), then: the answer is ready
  h.controller.stop();
});

test('caregiver audio owns the microphone until hangup; battery and camera stay active', async () => {
  const reports=[];let battery;
  const h=harness({watchBattery: fn => {battery=fn;return () => {};},reportBattery: async (id,level,charging) => reports.push([Math.round(level),charging])});
  await h.controller.start('en');await h.listening();
  const count=h.events.length;
  assert.equal(await h.controller.beginLiveVoice(async () => {}),true);
  assert.equal(h.controller.getSnapshot().phase,'paused');
  assert.equal(h.controller.getSnapshot().active,true);
  assert.equal(h.controller.getSnapshot().camera,true);
  h.controller.resume();await settle();
  assert.equal(h.events.length,count);
  battery(.64,false);battery(.641,false);battery(.64,true);
  assert.deepEqual(reports,[[64,false],[64,true]]);
  h.events.at(-1).result('What is in front of me',true);await settle();
  assert.equal(h.asked.length,0);
  let ended=false;
  h.controller.liveHangup=() => {ended=true;};
  h.controller.endLiveVoice();await settle();
  assert.equal(ended,true);
  assert.equal(h.controller.getSnapshot().liveCall,true);
  assert.equal(h.events.length,count); // wait for WebRTC audio cleanup before recognition
  h.controller.finishLiveVoice();await settle();
  assert.equal(h.controller.getSnapshot().liveCall,false);
  assert.equal(h.controller.getSnapshot().phase,'listening');
  assert.equal(h.events.length,count+1);
  h.controller.stop();
});

test('the phone hearing its own voice is told apart from the user speaking over it', () => {
  const answer = 'A closed door straight ahead, and a chair on your left.';
  for (const heard of ['A closed door straight', 'a close door straight ahead', 'chair on your left', 'and a chair', 'a']) {
    assert.equal(isOwnVoice(heard, answer), true, heard);
  }
  for (const heard of ['what is on my left', "what's behind me", 'help me', 'turn the camera off', 'read the sign']) {
    assert.equal(isOwnVoice(heard, answer), false, heard);
  }
  assert.equal(isOwnVoice('مساعدة', 'باب مغلق أمامك'), false);
  assert.equal(isOwnVoice('au secours', 'Une porte fermée devant vous.'), false);
});

async function speakingAnswer() {
  const h = harness();
  await h.controller.start('en'); await h.listening();
  h.events.at(-1).result('What is in front of me', true);
  await settle(); await wait(50); await settle();
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  // The listener started when the answer began; stopSpeech is also called before every sentence, so count from here.
  const before = h.stopped();
  return { ...h, overAnswer: h.events.at(-1), cutOff: () => h.stopped() > before };
}

test('a question asked while an answer is read stops it and is asked straight away', async () => {
  const h = await speakingAnswer();
  h.overAnswer.result('what is on my', false);  // not finished yet: keep talking
  await settle();
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  h.overAnswer.result('what is on my left', true);
  await settle(); await wait(50); await settle();
  assert.ok(h.cutOff());
  assert.deepEqual(h.asked, ['What is in front of me', 'what is on my left']);
  h.controller.stop();
});

test('help said while an answer is read starts the SOS countdown at once', async () => {
  const h = await speakingAnswer();
  h.overAnswer.result('help me', true);
  await settle(); await wait(50); await settle();
  assert.ok(h.cutOff());
  assert.equal(h.controller.getSnapshot().sos, 'countdown');
  assert.match(h.spoken.at(-1), /Sending a help alert/);
  assert.deepEqual(h.asked, ['What is in front of me']);
  h.controller.stop();
});

test('the phone hearing its own answer, even as a finished sentence, does not interrupt it', async () => {
  const h = await speakingAnswer();
  h.overAnswer.result('a close door straight ahead', true);
  h.overAnswer.result('and a chair on your left', true);
  await settle(); await wait(50); await settle();
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  assert.equal(h.cutOff(), false);
  assert.deepEqual(h.asked, ['What is in front of me']);
  h.controller.stop();
});

test('partial stop and unrelated ASR fragments cannot cut off a spoken answer', async () => {
  const h = await speakingAnswer();
  h.overAnswer.result('stop', false);
  h.overAnswer.result('Thank you for watching this video', true);
  h.overAnswer.result('شكرا على المشاهدة', true);
  await settle();
  assert.equal(h.cutOff(), false);
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  h.overAnswer.result('stop', true);
  await settle();
  assert.equal(h.cutOff(), false);
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  h.controller.stop();
});

test('retired playback listener cannot stop a later answer', async () => {
  const h = await speakingAnswer();
  const old = h.overAnswer;
  old.end();
  await wait(250); await settle();
  old.result('what is on my left', true);
  await settle();
  assert.equal(h.cutOff(), false);
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  h.events.at(-1).result('what is on my right', true);
  await settle(); await wait(50); await settle();
  assert.equal(h.cutOff(), true);
  assert.deepEqual(h.asked, ['What is in front of me', 'what is on my right']);
  h.controller.stop();
});

test('where am I is a command in three languages, but questions about where things are stay questions', () => {
  for (const sentence of ['Where am I?', 'where am I right now', "what's my location", 'which street is this', 'وين أنا', 'أين أنا الآن', 'شو موقعي', 'où suis-je', 'je suis où', 'quelle est mon adresse']) {
    assert.equal(detectCommand(sentence), 'where', sentence);
  }
  for (const question of ['Where are my keys?', 'where is the door', 'وين المفاتيح', 'où est la porte', 'Where am I going to find a chair?']) {
    assert.equal(detectCommand(question), null, question);
  }
});

test('the place is said with only the parts the phone found', () => {
  assert.equal(placeAnswer('en', { status: 'found', street: 'Hamra Street', number: '12', name: '12', district: 'Ras Beirut', city: 'Beirut' }),
    'You are on 12 Hamra Street, in Ras Beirut, Beirut.');
  assert.equal(placeAnswer('en', { status: 'found', street: 'Bliss Street', name: 'AUB Medical Center', city: 'Beirut' }),
    'You are on Bliss Street, near AUB Medical Center, in Beirut.');
  assert.equal(placeAnswer('en', { status: 'found', district: 'Hamra', city: 'Hamra' }), 'You are in Hamra.');
  assert.equal(placeAnswer('fr', { status: 'found', street: 'Rue Hamra', city: 'Beyrouth' }), 'Vous êtes sur Rue Hamra, à Beyrouth.');
  assert.equal(placeAnswer('ar', { status: 'found', street: 'شارع الحمرا', city: 'بيروت' }), 'أنت في شارع الحمرا، في بيروت.');
  assert.match(placeAnswer('en', { status: 'permission' }), /location access/);
  assert.match(placeAnswer('en', { status: 'servicesOff' }), /turned off/);
  assert.match(placeAnswer('en', { status: 'found' }), /not the street name/);
});

test('where am I is answered on the phone, never sent to the server as a question', async () => {
  const h = harness({ place: async () => ({ status: 'found', street: 'Hamra Street', city: 'Beirut' }) });
  await h.controller.start('en'); await h.listening();
  h.events.at(-1).result('where am I', true); await h.listening();
  assert.deepEqual(h.asked, []);
  assert.equal(h.spoken.at(-1), 'You are on Hamra Street, in Beirut.');
  assert.equal(h.controller.getSnapshot().phase, 'listening');
  h.controller.stop();
});

test('a failed location lookup is said honestly and the session keeps listening', async () => {
  const h = harness({ place: async () => { throw new Error('gps'); } });
  await h.controller.start('en'); await h.listening();
  h.events.at(-1).result('where am I', true); await h.listening();
  assert.match(h.spoken.at(-1), /couldn't find your location/);
  assert.equal(h.controller.getSnapshot().phase, 'listening');
  h.controller.stop();
});

test('a location lookup that never finishes is given up after 15 seconds and the session keeps listening', async t => {
  let signal;
  const h = harness({ place: aborted => { signal = aborted; return new Promise(() => {}); } });
  await h.controller.start('en'); await h.listening();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  h.events.at(-1).result('where am I', true);
  for (let i = 0; i < 50 && !signal; i++) await Promise.resolve();
  assert.ok(signal, 'the lookup started');
  t.mock.timers.tick(15000);
  t.mock.timers.reset();
  await h.listening();
  assert.equal(signal.aborted, true);
  assert.match(h.spoken.at(-1), /couldn't find your location/);
  assert.equal(h.controller.getSnapshot().phase, 'listening');
  h.controller.stop();
});

test('repeating the same question over its answer does not leave the microphone off', async () => {
  const h = harness();
  await h.controller.start('en'); await h.listening();
  h.events.at(-1).result('What is in front of me', true);
  await settle(); await wait(50); await settle();
  assert.equal(h.controller.getSnapshot().phase, 'speaking');
  h.events.at(-1).result('What is in front of me', true);  // the same question again, a moment later
  await h.listening(); await h.listening();
  assert.equal(h.asked.length, 1);  // not asked twice
  assert.equal(h.controller.getSnapshot().phase, 'listening');
  h.controller.stop();
});

test('Stop closes a caregiver call and resumes no delayed announcement', async () => {
  const h=harness();await h.controller.start('en');await h.listening();
  let finish;const starting=h.controller.beginLiveVoice(() => new Promise(resolve => {finish=resolve;}));
  await settle();h.controller.stop();finish();
  assert.equal(await starting,false);assert.equal(h.controller.getSnapshot().active,false);
});
