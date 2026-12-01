jest.mock('../src/voice/localVoice', () => ({ memoryAudio: { play: jest.fn(), stopPlayback: jest.fn(async () => {}) } }));
jest.mock('../src/platform/network', () => ({ nativeFetch: jest.fn() }));
jest.mock('../src/platform/capabilities', () => ({ loadRtc: jest.fn() }));
import { liveChime } from '../src/voice/liveVoice';
import { memoryAudio } from '../src/voice/localVoice';
import { decode64 } from '../src/voice/pcm';

beforeEach(() => { jest.clearAllMocks(); });

test('the call chime is long enough to fill an Android stream buffer, so it actually plays', async () => {
  (memoryAudio!.play as jest.Mock).mockResolvedValue('done');
  await liveChime();
  const wav = decode64((memoryAudio!.play as jest.Mock).mock.calls[0][0]);
  // Android MODE_STREAM starts only once its buffer is full (at least 8192 bytes, often more).
  expect(wav.length - 44).toBeGreaterThanOrEqual(16000);
});

test('a chime that fails to play never cancels the caregiver call', async () => {
  (memoryAudio!.play as jest.Mock).mockRejectedValue(Error('audio_playback'));
  await expect(liveChime()).resolves.toBeUndefined();
});
