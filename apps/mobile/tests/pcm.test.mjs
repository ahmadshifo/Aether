import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode64, encode64, wav16, UtteranceBuffer } from '../src/voice/pcm.ts';

test('PCM roundtrips base64 and is packed into a valid mono 16 kHz WAV', () => {
  const input = Uint8Array.from([1, 0, 255, 127, 0, 128]);
  assert.deepEqual(decode64(encode64(input)), input);
  const wav = wav16([input]), view = new DataView(wav.buffer);
  assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), 'RIFF');
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(40, true), input.length);
  assert.deepEqual(wav.subarray(44), input);
});
test('silence does not trigger inference; speech ends after bounded silence', () => {
  const vad = new UtteranceBuffer(), chunk = new Uint8Array(3200);
  for (let i = 0; i < 300; i++) assert.equal(vad.push(chunk, 0), null);
  for (let i = 0; i < 5; i++) assert.equal(vad.push(chunk, .1), null);
  for (let i = 0; i < 8; i++) assert.equal(vad.push(chunk, 0), null);
  const wav = vad.push(chunk, 0);  // 9 x 0.1 s = 0.9 s of quiet ends the question
  assert.ok(wav && wav.length < 65000);
  assert.equal(vad.push(chunk, 0), null);
});
test('continuous speech is bounded to 15 seconds and clear drops pending audio', () => {
  const vad = new UtteranceBuffer(), chunk = new Uint8Array(3200);
  for (let i = 0; i < 149; i++) assert.equal(vad.push(chunk, .1), null);
  assert.equal(vad.push(chunk, .1).length, 480044);
  vad.push(chunk, .1); vad.clear();
  for (let i = 0; i < 10; i++) assert.equal(vad.push(chunk, 0), null);
});

test('quiet microphones: normal speech well above a quiet room is detected', () => {
  // Galaxy A53 field levels: room about 0.001, normal speech about 0.006-0.0075 (below the old fixed 0.015).
  const vad = new UtteranceBuffer(), chunk = new Uint8Array(3200);
  for (let i = 0; i < 20; i++) assert.equal(vad.push(chunk, .001), null);
  for (let i = 0; i < 5; i++) assert.equal(vad.push(chunk, .007), null);
  assert.equal(vad.hasSpeech, true);
  let wav = null;
  for (let i = 0; i < 12 && !wav; i++) wav = vad.push(chunk, .001);
  assert.ok(wav, 'quiet but clear speech should produce an utterance');
});
test('steady background noise is learned and does not count as speech', () => {
  const vad = new UtteranceBuffer(), chunk = new Uint8Array(3200);
  // A fan or street at a constant level: after the floor adapts, it never claims input.
  for (let i = 0; i < 200; i++) vad.push(chunk, .006);
  vad.clear();
  for (let i = 0; i < 100; i++) assert.equal(vad.push(chunk, .006), null);
  assert.equal(vad.hasSpeech, false);
  // Speech clearly above that noise is still heard.
  for (let i = 0; i < 5; i++) vad.push(chunk, .03);
  assert.equal(vad.hasSpeech, true);
});
test('the speech level never rises above the original 0.015, so loud microphones behave as before', () => {
  const vad = new UtteranceBuffer(), chunk = new Uint8Array(3200);
  for (let i = 0; i < 200; i++) vad.push(chunk, .012);
  vad.clear();
  for (let i = 0; i < 5; i++) vad.push(chunk, .016);
  assert.equal(vad.hasSpeech, true);
});

test('speech activity ignores short noises, protects an in-progress pause, and resets after an utterance', () => {
  const vad = new UtteranceBuffer(), chunk = new Uint8Array(1600); // 50 ms
  for (let i = 0; i < 10; i++) vad.push(chunk, 0);
  assert.equal(vad.hasSpeech, false);
  vad.push(chunk, .1); vad.push(chunk, .1);
  assert.equal(vad.hasSpeech, false);
  vad.push(chunk, .1);
  assert.equal(vad.hasSpeech, true);
  for (let i = 0; i < 17; i++) vad.push(chunk, 0);  // 0.85 s pause: still the same question
  assert.equal(vad.hasSpeech, true);
  assert.ok(vad.push(chunk, 0));
  assert.equal(vad.hasSpeech, false);
});
