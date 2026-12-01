jest.mock('../src/voice/localVoice', () => ({ memoryAudio: { routeSpeaker: jest.fn(async () => {}) } }));
jest.mock('../src/platform/network', () => ({ nativeFetch: jest.fn() }));
jest.mock('../src/platform/capabilities', () => ({ loadRtc: jest.fn() }));
import { LiveVoiceReceiver } from '../src/voice/liveVoice';
import { memoryAudio } from '../src/voice/localVoice';
import { nativeFetch } from '../src/platform/network';
import { loadRtc } from '../src/platform/capabilities';

class Peer {
  listeners = new Map<string, () => void>();
  connectionState = 'new';
  addTransceiver = jest.fn();
  addEventListener = (name: string, callback: () => void) => this.listeners.set(name, callback);
  getStats = jest.fn(async () => new Map());
  close = jest.fn();
}
const originalSocket = global.WebSocket;
let peer: Peer;
beforeEach(() => {
  jest.useFakeTimers(); jest.clearAllMocks();
  (memoryAudio!.routeSpeaker as jest.Mock).mockImplementation(async () => {});
  (loadRtc as jest.Mock).mockReturnValue({ RTCPeerConnection: class { constructor() { return peer = new Peer(); } } });
  global.WebSocket = class { readyState = 1; close() {} send() {} } as any;
  (nativeFetch as jest.Mock).mockImplementation(async url => new Response(JSON.stringify(
    url.includes('/pending?') ? { call: { call_id: 'test-call' } } : { ticket: 'synthetic-ticket' })));
});
afterEach(() => { jest.useRealTimers(); global.WebSocket = originalSocket; });

test('call waits for announcement, and recognition resumes only after audio route cleanup', async () => {
  let announced!: (value: boolean) => void, releaseRoute!: () => void;
  const begin = jest.fn(() => new Promise<boolean>(resolve => { announced = resolve; }));
  const ended = jest.fn(), failed = jest.fn();
  const receiver = new LiveVoiceReceiver('http://localhost:8002', 'session', () => 'en', begin, ended, failed);
  receiver.start(); await jest.advanceTimersByTimeAsync(0);
  expect(loadRtc).not.toHaveBeenCalled();
  announced(true); await jest.advanceTimersByTimeAsync(0);
  expect(peer.addTransceiver).not.toHaveBeenCalled();  // the offer makes the audio line; the phone's mic joins it
  peer.connectionState = 'connected'; peer.listeners.get('connectionstatechange')!();
  expect(memoryAudio!.routeSpeaker).toHaveBeenLastCalledWith(true);
  (memoryAudio!.routeSpeaker as jest.Mock).mockImplementation(enabled => enabled ? Promise.resolve() : new Promise<void>(resolve => { releaseRoute = resolve; }));
  const ending = receiver.end();
  expect(peer.close).toHaveBeenCalledTimes(1);
  expect(ended).not.toHaveBeenCalled();
  releaseRoute(); await ending;
  expect(ended).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
  receiver.stop(); await jest.advanceTimersByTimeAsync(0);
  expect(ended).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test('a stalled announcement times out and cannot join after its call has ended', async () => {
  let announced!: (value: boolean) => void;
  const begin = () => new Promise<boolean>(resolve => { announced = resolve; });
  const ended = jest.fn(), failed = jest.fn();
  const receiver = new LiveVoiceReceiver('http://localhost:8002', 'session', () => 'en', begin, ended, failed);
  receiver.start(); await jest.advanceTimersByTimeAsync(0);
  await jest.advanceTimersByTimeAsync(25000);
  expect(failed).toHaveBeenCalledTimes(1);
  expect(ended).toHaveBeenCalledTimes(1);
  announced(true); await jest.advanceTimersByTimeAsync(0);
  expect(loadRtc).not.toHaveBeenCalled();
  expect((nativeFetch as jest.Mock).mock.calls.some(([url]) => url.endsWith('/join'))).toBe(false);
  receiver.stop();
  expect(jest.getTimerCount()).toBe(0);
});

test('the phone sends its microphone back, so the caregiver hears the user (two-way call)', async () => {
  const micTrack = { stop: jest.fn() }, mic = { getTracks: () => [micTrack], getAudioTracks: () => [micTrack] };
  const getUserMedia = jest.fn(async () => mic);
  const sockets: any[] = [];
  global.WebSocket = class { readyState = 1; sent: string[] = []; onmessage?: (event: { data: string }) => Promise<void>;
    constructor() { sockets.push(this); } close() {} send(value: string) { this.sent.push(value); } } as any;
  (loadRtc as jest.Mock).mockReturnValue({
    RTCPeerConnection: class { constructor() { return peer = Object.assign(new Peer(), {
      remoteDescription: null as unknown, addTrack: jest.fn(),
      setRemoteDescription: jest.fn(async (value: unknown) => { (peer as any).remoteDescription = value; }),
      createAnswer: jest.fn(async () => ({ type: 'answer', sdp: 'v=0 answer' })), setLocalDescription: jest.fn(async () => {}),
    }); } },
    RTCSessionDescription: class { constructor(value: unknown) { return value; } },
    mediaDevices: { getUserMedia },
  });
  const receiver = new LiveVoiceReceiver('http://localhost:8002', 'session', () => 'en', async () => true, jest.fn(), jest.fn());
  receiver.start(); await jest.advanceTimersByTimeAsync(0);
  const socket = sockets[0];
  await socket.onmessage({ data: JSON.stringify({ type: 'offer', sdp: 'v=0 offer' }) });
  expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
  expect((peer as any).addTrack).toHaveBeenCalledWith(micTrack, mic);
  // The microphone joins after the offer and before the answer, so the answer is two-way.
  expect((peer as any).addTrack.mock.invocationCallOrder[0]).toBeLessThan((peer as any).createAnswer.mock.invocationCallOrder[0]);
  expect(socket.sent.some((value: string) => JSON.parse(value).type === 'answer')).toBe(true);
  await receiver.end();
  expect(micTrack.stop).toHaveBeenCalled();
  receiver.stop();
});
