// Member 2: live data from the AI backend for the dashboard pages.
// useStatus: service health, re-checked every 15 s and on demand. useQuestions: the account's Q&A history.
import { useCallback, useEffect, useRef, useState } from 'react';
import { memoryClient } from '../services/memoryClient.js';
import { assistantClient } from '../services/assistantClient.js';

const STATUS_EVERY_MS = 15000;
const UNKNOWN = { streaming: 'connecting', multimedia: 'connecting', ai: 'connecting' };

// Service health + the live session from GET /api/v1/status, refreshed every few seconds. Used by Overview and System status.
export function useStatus() {
  const [state, setState] = useState({ status: UNKNOWN, details: {}, liveSession: null, loaded: false, error: null, checking: true });
  const timer = useRef(0);
  const alive = useRef(true);

  // Fetches the status once.
  const check = useCallback(async () => {
    window.clearTimeout(timer.current);
    setState((current) => ({ ...current, checking: true }));
    try {
      const data = await assistantClient.status();
      if (!alive.current) return;
      setState({
        status: { streaming: data.streaming, multimedia: data.multimedia, ai: data.ai },
        details: data.details ?? {}, liveSession: data.live_session, loaded: true, error: null, checking: false,
      });
    } catch (error) {
      if (!alive.current) return;
      // The AI backend itself is unreachable: nothing behind it can be confirmed either.
      setState({ status: { streaming: 'offline', multimedia: 'offline', ai: 'offline' },
        details: { ai: error.message }, liveSession: null, loaded: true, error: error.message, checking: false });
    }
    if (alive.current) timer.current = window.setTimeout(check, STATUS_EVERY_MS);
  }, []);

  useEffect(() => {
    alive.current = true;
    check();
    return () => { alive.current = false; window.clearTimeout(timer.current); };
  }, [check]);

  return { ...state, check };
}

// The account's questions and answers from GET /api/v1/questions. Used by Overview, AI history and Profile.
export function useQuestions() {
  const [state, setState] = useState({ questions: [], loading: true, error: null });

  // Loads (or reloads) the list.
  const reload = useCallback(async () => {
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      // Follow next_cursor so counts and lists cover the whole 24 hours, not just the first page.
      const questions = [];
      let cursor;
      for (let page = 0; page < 20; page += 1) {
        const data = await assistantClient.questions({ limit: 100, cursor });
        questions.push(...data.questions);
        cursor = data.next_cursor;
        if (!cursor) break;
      }
      setState({ questions, loading: false, error: null });
    } catch (error) {
      setState({ questions: [], loading: false, error: error.message });
    }
  }, []);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

// The account's saved frames (newest first) from the multimedia service.
// Recent saved frames for Overview's "Recently remembered".
export function useRecentFrames() {
  const [state, setState] = useState({ frames: [], loading: true, error: null });
  useEffect(() => {
    let alive = true;
    memoryClient.recentFrames()
      .then((frames) => { if (alive) setState({ frames, loading: false, error: null }); })
      .catch((error) => { if (alive) setState({ frames: [], loading: false, error: error.message }); });
    return () => { alive = false; };
  }, []);
  return state;
}
