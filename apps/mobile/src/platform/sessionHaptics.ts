import { Vibration } from 'react-native';

// Waits, unless cancelled.
function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
  });
}

/** A short buzz: once when the phone starts listening, twice when an answer is ready, and a tiny tick ('heard')
 *  the moment a question is understood, so the user knows it is being answered. */

// One or two short buzzes (listening, answer ready) or a tiny tick (question heard). Used by controller.ts.
export function buzz(times: 1 | 2 | 'heard', enabled: boolean) {
  if (!enabled) return;
  try { Vibration.vibrate(times === 'heard' ? 25 : times === 1 ? 70 : [0, 70, 130, 70]); } catch { /* Unsupported device. */ }
}

// The two start pulses before the camera opens. Used by Account.tsx.
export async function sessionHaptics(enabled: boolean, signal?: AbortSignal) {
  if (!enabled || signal?.aborted) return;
  const cancel = () => { try { Vibration.cancel(); } catch { /* Unsupported device. */ } };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    // Two full pulses, separated by 120 ms. iOS fixes each vibration at about
    // 400 ms; finish both before camera/dictation can suppress the feedback.
    for (const duration of [520, 400]) {
      if (signal?.aborted) return;
      Vibration.vibrate(400);
      await wait(duration, signal);
    }
  } catch { /* Feedback must not prevent a session. */ }
  finally { signal?.removeEventListener('abort', cancel); }
}
