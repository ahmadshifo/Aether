import { playWav, playbackDeadline } from '../src/voice/playback';
import { wav16 } from '../src/voice/pcm';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

test('stalled native playback is stopped and rejected even without a native completion', async () => {
  const audio = { play: jest.fn(() => new Promise<'done'>(() => {})), stopPlayback: jest.fn(async () => {}) };
  const result = playWav(audio, wav16([new Uint8Array(96000)]), 1, 'greeting').catch(error => error.message);
  await jest.advanceTimersByTimeAsync(10999);
  expect(audio.stopPlayback).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(await result).toBe('audio_playback_timeout');
  expect(audio.stopPlayback).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test('Stop settles immediately even if native playback and stop promises never finish', async () => {
  const audio = { play: jest.fn(() => new Promise<'done'>(() => {})), stopPlayback: jest.fn(() => new Promise<void>(() => {})) };
  const controller = new AbortController();
  const result = playWav(audio, wav16([new Uint8Array(32000)]), 1, 'answer', controller.signal);
  controller.abort();
  expect(await result).toBe('cancelled');
  expect(audio.stopPlayback).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test('long slower answers keep their full duration and completion cancels the watchdog', async () => {
  let complete!: (value: 'done') => void;
  const audio = { play: jest.fn(() => new Promise<'done'>(resolve => { complete = resolve; })), stopPlayback: jest.fn(async () => {}) };
  const controller = new AbortController();
  const result = playWav(audio, wav16([new Uint8Array(640000)]), .5, 'long-answer', controller.signal);
  await jest.advanceTimersByTimeAsync(47999);
  expect(audio.stopPlayback).not.toHaveBeenCalled();
  complete('done');
  expect(await result).toBe('done');
  controller.abort();
  expect(audio.stopPlayback).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

test('duration calculation skips padded metadata and rejects truncated WAV bodies', () => {
  const plain = wav16([new Uint8Array(32000)]), wav = new Uint8Array(plain.length + 12);
  wav.set(plain.subarray(0, 12));
  wav.set([74, 85, 78, 75, 3, 0, 0, 0, 1, 2, 3, 0], 12);
  wav.set(plain.subarray(12), 24);
  new DataView(wav.buffer).setUint32(4, wav.length - 8, true);
  expect(playbackDeadline(wav, 1)).toBe(9000);
  expect(() => playbackDeadline(wav.subarray(0, wav.length - 1), 1)).toThrow('invalid_audio');
});

test('an already cancelled request never touches the audio device', async () => {
  const audio = { play: jest.fn(), stopPlayback: jest.fn() }, controller = new AbortController();
  controller.abort();
  expect(await playWav(audio, new Uint8Array(), 1, 'cancelled', controller.signal)).toBe('cancelled');
  expect(audio.play).not.toHaveBeenCalled();
  expect(audio.stopPlayback).not.toHaveBeenCalled();
});
