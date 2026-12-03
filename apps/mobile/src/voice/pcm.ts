// Browser-compatible base64 helpers; no files or filesystem APIs.
// ---------- audio helpers ----------

// Base64 -> bytes.
export function decode64(value: string): Uint8Array {
  const raw = atob(value);
  return Uint8Array.from(raw, char => char.charCodeAt(0));
}

// Bytes -> base64.
export function encode64(value: Uint8Array): string {
  let raw = '';
  for (let i = 0; i < value.length; i += 8192) raw += String.fromCharCode(...value.subarray(i, i + 8192));
  return btoa(raw);
}

// Builds a 16 kHz WAV file from audio chunks. Sent to the laptop speech model.
export function wav16(chunks: Uint8Array[]): Uint8Array {
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const wav = new Uint8Array(44 + size), view = new DataView(wav.buffer);

  // Writes text into the WAV header.
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) wav[offset + i] = value.charCodeAt(i); };
  text(0, 'RIFF'); view.setUint32(4, 36 + size, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, size, true);
  let offset = 44;
  for (const chunk of chunks) { wav.set(chunk, offset); offset += chunk.length; }
  return wav;
}

// Speech must be clearly louder than the room. The level adapts to each phone's microphone:
// some (e.g. Galaxy A53) deliver normal speech around 0.006 RMS, others around 0.05.
const SPEECH_MIN = 0.004, SPEECH_MAX = 0.015, ABOVE_NOISE = 3;

// ---------- one spoken question ----------

// Collects microphone audio until the user stops talking. Used by localVoice.ts.
export class UtteranceBuffer {
  private chunks: Uint8Array[] = [];
  private leading: Uint8Array[] = [];
  private samples = 0;
  private voiced = 0;
  private silence = 0;
  // Background level, learned only from non-speech audio. Kept across utterances.
  private noise = 0.001;

  // How loud counts as speech (adapts to the room).
  private get threshold() { return Math.min(SPEECH_MAX, Math.max(SPEECH_MIN, this.noise * ABOVE_NOISE)); }
  // Signal real speech before the final WAV/transcript is ready. A short noise
  // below the same 150 ms minimum used for transcription does not claim input.
  // True once enough speech was heard.
  get hasSpeech() { return this.voiced >= 2400; }

  // Adds audio; returns the finished WAV when the user stops talking.
  push(pcm: Uint8Array, rms: number): Uint8Array | null {
    const count = pcm.length / 2;
    const speech = rms >= this.threshold;
    // Learn the room: fall fast when it gets quieter, rise fast on non-speech sound, and rise only
    // very slowly during "speech", so a constant hum (fan, street) is learned within seconds while a
    // real question of a few seconds barely moves the level.
    if (rms < this.noise) this.noise += (rms - this.noise) * 0.2;
    else this.noise += (rms - this.noise) * (speech ? 0.002 : 0.05);
    if (speech) {
      if (!this.chunks.length) {
        this.chunks.push(...this.leading); this.samples = this.leading.reduce((sum, item) => sum + item.length / 2, 0);
        this.leading = [];
      }
      this.voiced += count; this.silence = 0;
    } else if (!this.chunks.length) {
      this.leading.push(pcm);
      while (this.leading.reduce((sum, item) => sum + item.length, 0) > 9600) this.leading.shift();
      return null;
    } else this.silence += count;
    this.chunks.push(pcm); this.samples += count;
    // 0.9 s of quiet (14 400 samples at 16 kHz) ends the question: short enough to feel quick,
    // long enough for a normal pause between words.
    if (this.samples >= 240000 || this.silence >= 14400) {
      const result = this.voiced >= 2400 ? wav16(this.chunks) : null;
      this.clear(); return result;
    }
    return null;
  }

  // Empties the buffer.
  clear() { this.chunks = []; this.leading = []; this.samples = 0; this.voiced = 0; this.silence = 0; }
}
