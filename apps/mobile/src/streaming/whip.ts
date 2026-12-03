// Native protocol adaptation of mobile/frontend/src/whipPublisher.ts at bb54dbd (the PWA, since removed).
// Video link state shown on the assistant screen.
export type Transport = 'off' | 'connecting' | 'reconnecting' | 'connected' | 'failed';
type Description = { type: 'offer' | 'answer'; sdp?: string };

// The WebRTC connection the publisher uses (react-native-webrtc).
export interface Peer {
  iceGatheringState: string; connectionState: string; localDescription: Description | null;
  createOffer(): Promise<Description>; setLocalDescription(value: Description): Promise<void>;
  setRemoteDescription(value: Description): Promise<void>; close(): void;
  addEventListener(name: string, fn: () => void): void; removeEventListener(name: string, fn: () => void): void;
}

// The address to delete the stream later, from the server's reply.
export function resourceLocation(location: string | null, endpoint: string) {
  if (!location) throw Error('whip_location');
  const url = new URL(location, endpoint);
  if (url.origin !== new URL(endpoint).origin || url.username || url.password || url.hash) throw Error('whip_location');
  return url.href;
}

// Sends the camera to MediaMTX using WHIP. Used by streaming/recovery.ts.
export class WhipPublisher {
  private stopped = false;
  private resource?: string;
  private abort = new AbortController();
  private listeners: (() => void)[] = [];
  private transportTimer?: ReturnType<typeof setTimeout>;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  // authorize: a short key from the AI backend; MediaMTX accepts video only from the session's own account.
  constructor(private pc: Peer, private state: (value: Transport) => void, private fetcher: typeof fetch = fetch, private timeout = 12000, private disconnectGrace = 4000,
    private authorize?: () => Promise<string>) {}

  // Marks the stream failed.
  private fail() { if (this.stopped) return; try { this.stop(); } finally { this.state('failed'); } }

  // Connects: offer, token, POST to the video server, answer.
  async start(endpoint: string) {
    if (this.stopped) return;
    this.state('connecting');
    const onConnection = () => {
      if (this.stopped) return;
      if (this.pc.connectionState === 'connected') { clearTimeout(this.transportTimer); clearTimeout(this.disconnectTimer); this.disconnectTimer = undefined; this.state('connected'); }
      else if (this.pc.connectionState === 'disconnected') {
        this.state('reconnecting');
        // ICE can recover on its own during a short Wi-Fi interruption.
        this.disconnectTimer ??= setTimeout(() => this.fail(), this.disconnectGrace);
      } else if (['failed', 'closed'].includes(this.pc.connectionState)) this.fail();
    };
    this.pc.addEventListener('connectionstatechange', onConnection);
    this.listeners.push(() => this.pc.removeEventListener('connectionstatechange', onConnection));
    try {
      await this.pc.setLocalDescription(await this.pc.createOffer());
      if (this.stopped) return;
      await this.waitForIce();
      if (this.stopped) return;
      const sdp = this.pc.localDescription?.sdp;
      if (!sdp?.startsWith('v=0')) throw Error('whip_sdp');
      const token = this.authorize ? await this.authorize() : undefined;
      if (this.stopped) return;
      const timer = setTimeout(() => this.abort.abort(), this.timeout);
      try {
        const response = await this.fetcher(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/sdp', Accept: 'application/sdp', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: sdp, signal: this.abort.signal, credentials: 'omit', redirect: 'error' });
        if (response.redirected || response.status !== 201) throw Error(`whip_response_${response.status}`);
        this.resource = resourceLocation(response.headers.get('Location'), endpoint);
        // An aborted native POST can still return a created resource. Always delete it.
        if (this.stopped) { this.deleteResource(); return; }
        const answer = await response.text();
        if (!response.headers.get('Content-Type')?.toLowerCase().startsWith('application/sdp') || !answer.startsWith('v=0') || !/m=video\s/.test(answer)) throw Error('whip_sdp');
        if (this.stopped) return;
        await this.pc.setRemoteDescription({ type: 'answer', sdp: answer });
        if (this.stopped) return;
        onConnection();
        if (!this.stopped && this.pc.connectionState !== 'connected') this.transportTimer = setTimeout(() => this.fail(), this.timeout);
      } finally { clearTimeout(timer); }
    } catch (error) { if (!this.stopped) { this.fail(); throw error; } }
  }

  // Stops sending and closes the connection.
  stop() {
    if (this.stopped) return;
    this.stopped = true; this.abort.abort(); clearTimeout(this.transportTimer); clearTimeout(this.disconnectTimer);
    this.listeners.splice(0).forEach(fn => fn());
    try { this.pc.close(); } finally { this.deleteResource(); }
  }

  // Tells the video server the stream is gone.
  private deleteResource() {
    const resource = this.resource; this.resource = undefined; if (!resource) return;
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 3000);
    void this.fetcher(resource, { method: 'DELETE', signal: abort.signal, credentials: 'omit', redirect: 'error' }).catch(() => {}).finally(() => clearTimeout(timer));
  }

  // Waits until network addresses are gathered.
  private waitForIce() {
    if (this.pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => { clearTimeout(timer); this.pc.removeEventListener('icegatheringstatechange', changed); this.abort.signal.removeEventListener('abort', aborted); if (error) reject(error); else resolve(); };
      const changed = () => { if (this.pc.iceGatheringState === 'complete') finish(); };
      const aborted = () => finish(Error('cancelled'));
      const timer = setTimeout(() => finish(Error('ice_timeout')), this.timeout);
      this.pc.addEventListener('icegatheringstatechange', changed); this.abort.signal.addEventListener('abort', aborted, { once: true });
      if (this.abort.signal.aborted) aborted(); else changed();
    });
  }
}
