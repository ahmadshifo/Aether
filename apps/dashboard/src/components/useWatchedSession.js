// Member 2: which phone session this browser is watching. Nothing plays until Connect; Disconnect stops it.
// Shared by Overview and Live camera, so moving between the pages keeps the choice.
// While connected, a new session after the phone's Stop and Start is followed; the phone stopping disconnects.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { findLiveSessionId, useLiveSessionId } from './useLiveSessionId.js';

let state = { watching: null, looking: false, notice: '' };
const listeners = new Set();

// ---------- shared state (Overview and Live camera) ----------

// Changes the shared state and tells the listeners.
const update = (patch) => {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
};

// Lets React listen to the shared state.
const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// The current shared state.
const snapshot = () => state;

// The message shown when the phone isn't streaming.
const notStreaming = (email) => (email
  ? `Your phone isn't streaming yet. Open the Aether app, signed in as ${email}, press Start, then press Connect.`
  : 'No phone is streaming yet. Press Start in the Aether app, then press Connect.');

// ---------- hook ----------

// Connect / Disconnect to the phone's live video, shared by Overview and Live camera.
export function useWatchedSession(email) {
  const current = useSyncExternalStore(subscribe, snapshot);
  const liveId = useLiveSessionId(); // undefined until the first check, then the phone's session or null

  useEffect(() => {
    if (!state.watching || liveId === undefined) return;
    if (liveId === null) update({ watching: null, notice: 'The phone stopped streaming. Press Connect when it starts again.' });
    else if (liveId !== state.watching) update({ watching: liveId });
  }, [liveId]);

  // Connect button: starts watching the phone's session.
  const connect = useCallback(async () => {
    if (state.watching || state.looking) return;
    update({ looking: true, notice: '' });
    const id = await findLiveSessionId();
    if (!state.looking) return; // Disconnect was pressed while looking
    update(id ? { looking: false, watching: id } : { looking: false, notice: notStreaming(email) });
  }, [email]);

  // Disconnect button: stops watching.
  const disconnect = useCallback(() => update({ watching: null, looking: false, notice: '' }), []);

  return { ...current, liveId, connect, disconnect };
}
