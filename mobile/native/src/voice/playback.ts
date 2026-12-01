import { encode64 } from './pcm';

// The native player the WAV goes to.
type Player = {
  play(wav: string, rate: number, id: string): Promise<'done' | 'cancelled'>;
  stopPlayback(): Promise<void>;
};

/** Derive the deadline from PCM duration, including WAV metadata chunks. */

// How long a WAV may take to play before giving up.
export function playbackDeadline(wav: Uint8Array, rate: number): number {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  if (wav.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw Error('invalid_audio');
  let bytesPerSecond = 0, dataBytes = 0;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = view.getUint32(offset + 4, true), body = offset + 8;
    if (size > wav.length - body) throw Error('invalid_audio');
    if (tag(offset) === 'fmt ' && size >= 16) {
      bytesPerSecond = view.getUint32(body + 8, true);
    } else if (tag(offset) === 'data') dataBytes += size;
    offset = body + size + (size % 2);
  }
  if (!bytesPerSecond || !dataBytes || !Number.isFinite(rate)) throw Error('invalid_audio');
  // Native players clamp this same range. Allow startup and hardware recovery
  // time without imposing a short fixed limit on longer or slower answers.
  const duration = 1000 * dataBytes / bytesPerSecond / Math.max(.5, Math.min(1.55, rate));
  return Math.ceil(duration + 8000);
}

/** A stopped iOS graph may leave its native completion promise unresolved. */

// Plays a WAV and waits until it ends or is cancelled. Used by localVoice.ts.
export async function playWav(audio: Player, wav: Uint8Array, rate: number, id: string,
  signal?: AbortSignal): Promise<'done' | 'cancelled'> {
  if (signal?.aborted) return 'cancelled';
  const deadline = playbackDeadline(wav, rate), encoded = encode64(wav);
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (result?: 'done' | 'cancelled', error?: unknown) => {
      if (finished) return;
      finished = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(result!);
    };
    const stop = () => { void audio.stopPlayback().catch(() => {}); };
    const abort = () => { if (!finished) { finish('cancelled'); stop(); } };
    const timer = setTimeout(() => {
      finish(undefined, Error('audio_playback_timeout')); stop();
    }, deadline);
    signal?.addEventListener('abort', abort, { once: true });
    try { audio.play(encoded, rate, id).then(result => finish(result), error => finish(undefined, error)); }
    catch (error) { finish(undefined, error); }
  });
}
