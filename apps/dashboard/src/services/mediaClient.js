// Member 2: watches Member 1's MediaMTX stream over WebRTC/WHEP, with a watch key for the signed-in account's own session.
const WHEP_BASE = import.meta.env.VITE_MEDIA_WHEP_BASE_URL ?? 'http://localhost:8889';
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// Wait until the browser has listed its network candidates, so one POST carries the full offer.
// Waits until the browser has gathered its network addresses. Used by play().
function waitForIce(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    // Finishes waiting once.
    const done = () => {
      window.clearTimeout(timeout);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };

    // Watches for gathering to complete.
    const onChange = () => { if (pc.iceGatheringState === 'complete') done(); };
    // Send whatever was gathered after 3 s; local networks finish well before that.
    const timeout = window.setTimeout(done, 3000);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

export const mediaClient = {
  // Accepts a bare UUID, a "live/<uuid>" path or a whole MediaMTX log line.
  // Pulls a session UUID out of pasted text.
  parseSessionId(text) {
    return text.match(UUID_PATTERN)?.[0].toLowerCase() ?? null;
  },

  // live/<session_id>, the stream name in the video server.
  streamPath(sessionId) {
    return `live/${sessionId}/whep`;
  },

  // Starts receiving the stream into videoElement. Resolves to { stop }; onLost fires if the phone disconnects.
  // Plays a session's live video in a <video> element. Used by LiveStream.jsx.
  async play(sessionId, videoElement, onLost) {
    const url = `${WHEP_BASE}/${this.streamPath(sessionId)}`;
    const pc = new RTCPeerConnection();
    let resourceUrl = null;
    let stopped = false;

    // Stops the video and closes the connection.
    const stop = () => {
      if (stopped) return;
      stopped = true;
      pc.close();
      if (resourceUrl) void fetch(resourceUrl, { method: 'DELETE' }).catch(() => {});
    };

    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.ontrack = (event) => {
      videoElement.srcObject = event.streams[0] ?? new MediaStream([event.track]);
    };
    pc.onconnectionstatechange = () => {
      if (!stopped && ['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
        stop();
        onLost?.();
      }
    };

    try {
      // MediaMTX lets only this account watch: the AI backend gives a 60-second key for our own session.
      const key = await fetch('/api/v1/media/token', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, action: 'read' }),
      });
      if (!key.ok) throw new Error(key.status === 401 ? 'Log in again to watch the camera.' : 'This camera session is not on your account.');
      const { token } = await key.json();
      await pc.setLocalDescription(await pc.createOffer());
      await waitForIce(pc);

      let response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/sdp', Authorization: `Bearer ${token}` },
          body: pc.localDescription?.sdp ?? '',
        });
      } catch {
        throw new Error("Can't reach the video server. Check that Aether is running on this computer.");
      }
      if (response.status === 404) throw new Error('No live stream for this session ID yet.');
      if (response.status === 401) throw new Error('The video server refused this account. Log in again.');
      if (!response.ok) throw new Error(`The video server answered with an error (${response.status}).`);

      const location = response.headers.get('Location');
      if (location) resourceUrl = new URL(location, url).toString();
      await pc.setRemoteDescription({ type: 'answer', sdp: await response.text() });
    } catch (error) {
      stop();
      throw error;
    }

    return { stop };
  },
};
