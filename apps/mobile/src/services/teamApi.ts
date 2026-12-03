import { boundedFetch } from '../platform/config.ts';
import { parseUser } from '../auth/authClient.ts';
import type { HistoryLocation, Language } from '../shared/types.ts';
import { parseHistoryLocation } from '../storage/historyLocation.ts';
import type { DepthSnapshot } from '../session/depth.ts';

// Body of POST /api/v1/ask.
export type AskRequest = { session_id: string; question_id: string; question: string; language: Language; location?: HistoryLocation; depth?: DepthSnapshot };

// Reply of /ask.
export type AskResponse = { question_id: string; answer: string; language: Language; uncertain: boolean; evidence_frame_ids: string[]; location?: HistoryLocation };

// True for a UUID string.
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);

// Checks the /ask reply matches the question. Used by createTeamApi.
export function parseAnswer(value: unknown, request: AskRequest): AskResponse {
  const answer = value as Partial<AskResponse> | null;
  if (!answer || answer.question_id !== request.question_id || answer.language !== request.language
    || typeof answer.answer !== 'string' || !answer.answer.trim() || answer.answer.length > 32000
    || typeof answer.uncertain !== 'boolean' || !Array.isArray(answer.evidence_frame_ids)
    || answer.evidence_frame_ids.length > 100 || !answer.evidence_frame_ids.every(uuid)) throw Error('answer_invalid');
  const location = parseHistoryLocation(answer.location);
  return { question_id: answer.question_id, answer: answer.answer, language: answer.language,
    uncertain: answer.uncertain, evidence_frame_ids: [...new Set(answer.evidence_frame_ids)], ...(location ? { location } : {}) };
}

// ---------- backend calls ----------

// The phone's calls to the AI backend: ask, obstacle, SOS, camera, device, settings. Made in Account.tsx.
export function createTeamApi(origin: string, fetcher: typeof fetch = fetch, onUnauthorized = () => {}, timeoutMs?: number) {
  // One JSON request with the login cookie.
  async function send(path: string, method: string, body: unknown, signal: AbortSignal) {
    let response: Response;
    try { response = await boundedFetch(origin + path, { method, signal, credentials: 'include', cache: 'no-store',
      // Allow first-frame waits and the backend's bounded 30s vision retry budget.
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs ?? (path === '/api/v1/ask' ? 60000 : 20000), fetcher); }
    catch { throw Error(signal.aborted ? 'cancelled' : 'server_unavailable'); }
    if (signal.aborted) throw Error('cancelled');
    if (response.status === 401) { onUnauthorized(); throw Error('auth_lost'); }
    if ([404, 405, 501].includes(response.status)) throw Error(path.endsWith('/ask') ? 'answers_unavailable' : 'profile_unavailable');
    if (response.status === 422 && path.endsWith('/ask')) {
      const detail = await response.json().catch(() => null);
      const languageRejected = /\blanguage\b/i.test(detail?.error?.message ?? '') || detail?.detail?.some?.((item: { loc?: string[] }) => item.loc?.includes('language'));
      throw Error(languageRejected ? 'server_language_unavailable' : 'answer_invalid');
    }
    if (response.status === 429) throw Error('server_busy');
    if (!response.ok) throw Error('server_unavailable');
    return response.json().catch(() => { throw Error('answer_invalid'); });
  }
  return {
    async ask(request: AskRequest, signal: AbortSignal): Promise<AskResponse> {
      if (!uuid(request.session_id) || !uuid(request.question_id) || !request.question.trim() || request.question.length > 4000 || !['en', 'ar', 'fr'].includes(request.language)) throw Error('answer_invalid');
      return parseAnswer(await send('/api/v1/ask', 'POST', request, signal), request);
    },
    /** "I need help": saves an SOS alert (with the latest frames) and returns the account's emergency number. */
    async sos(sessionId: string, signal: AbortSignal): Promise<{ sos_number: string | null }> {
      const body = await send('/api/v1/sos', 'POST', { session_id: sessionId }, signal);
      return { sos_number: typeof body?.sos_number === 'string' && body.sos_number ? body.sos_number : null };
    },
    /** The account's emergency number, saved by a caregiver on the dashboard (null when none). */
    async sosNumber(signal: AbortSignal): Promise<string | null> {
      const body = await send('/api/v1/settings', 'GET', undefined, signal);
      return typeof body?.sos_number === 'string' && body.sos_number ? body.sos_number : null;
    },
    /** Saves the emergency number for this account (the same one the dashboard's Profile page shows). */
    async saveSosNumber(number: string, signal: AbortSignal): Promise<string | null> {
      const body = await send('/api/v1/settings', 'PUT', { sos_number: number }, signal);
      return typeof body?.sos_number === 'string' && body.sos_number ? body.sos_number : null;
    },
    /** Camera off/on by voice, so the dashboard shows "Camera paused by the user" instead of a stream error. */
    async setCamera(sessionId: string, paused: boolean, signal: AbortSignal): Promise<void> {
      await send('/api/v1/streams/camera', 'POST', { session_id: sessionId, paused }, signal);
    },
    /** The phone's battery, so the caregiver sees it on the dashboard (and gets a low-battery alert). */
    async device(sessionId: string, battery: number, charging: boolean, signal: AbortSignal): Promise<void> {
      await send('/api/v1/device', 'POST', { session_id: sessionId, battery: Math.round(battery), charging }, signal);
    },
    /** A 60-second key that lets MediaMTX accept this account's video (services/ai-backend/app/media.py). */
    async mediaToken(sessionId: string, signal: AbortSignal): Promise<string> {
      const body = await send('/api/v1/media/token', 'POST', { session_id: sessionId, action: 'publish' }, signal);
      if (typeof body?.token !== 'string' || !body.token) throw Error('server_unavailable');
      return body.token;
    },
    /** The spoken obstacle warning: what is close, where, and how far ("Careful: a closed door straight ahead, ..."). */
    async obstacle(request: { session_id: string; language: Language; near_m: number; depth: DepthSnapshot }, signal: AbortSignal): Promise<string> {
      const body = await send('/api/v1/obstacle', 'POST', request, signal);
      if (typeof body?.warning !== 'string' || !body.warning.trim()) throw Error('answer_invalid');
      return body.warning.trim();
    },
    /** Live narration: one new short line about the view ahead, or null when nothing new ({say, reason}). */
    async narrate(request: { session_id: string; language: Language }, signal: AbortSignal): Promise<{ say: string | null; reason: string }> {
      const body = await send('/api/v1/narration', 'POST', request, signal);
      const say = typeof body?.say === 'string' && body.say.trim() ? body.say.trim() : null;
      return { say, reason: typeof body?.reason === 'string' ? body.reason : 'unknown' };
    },
    /** Narration ended: the server forgets what it already said (204, no body, so the empty reply is ignored). */
    async narrationStopped(sessionId: string): Promise<void> {
      if (!uuid(sessionId)) return;
      await send(`/api/v1/narration/${sessionId}`, 'DELETE', undefined, new AbortController().signal).catch(() => {});
    },
    async updateName(name: string, userId: string, signal: AbortSignal) {
      name = name.trim();
      if (!name || [...name].length > 80) throw Error('invalid_name');
      const user = parseUser(await send('/api/v1/auth/me', 'PATCH', { name }, signal));
      if (user.user_id !== userId) throw Error('profile_invalid');
      return user;
    },
  };
}

// ---------- feature check (Connection screen) ----------

// Whether a backend feature answers.
export type Availability = 'available' | 'missing' | 'unknown';
export type TeamFeatures = Record<'answers' | 'history' | 'profile' | 'streams', Availability>;
export const unknownFeatures: TeamFeatures = { answers: 'unknown', history: 'unknown', profile: 'unknown', streams: 'unknown' };
// Presence in OpenAPI proves that a route is mounted, not that AI/DB providers work.
// Checks which backend features answer. Used by the Connection screen.
export async function inspectTeamApi(origin: string, fetcher: typeof fetch = fetch): Promise<TeamFeatures> {
  try {
    const response = await boundedFetch(`${origin}/openapi.json`, { credentials: 'omit' }, 5000, fetcher);
    if (!response.ok) return { ...unknownFeatures };
    const schema = await response.json();
    if (!schema?.paths || typeof schema.paths !== 'object') return { ...unknownFeatures };
    const route = (path: string, method: string): Availability => schema.paths[path]?.[method] ? 'available' : 'missing';
    return { answers: route('/api/v1/ask', 'post'), history: route('/api/v1/questions', 'get'),
      profile: route('/api/v1/auth/me', 'patch'), streams: route('/api/v1/streams/start', 'post') };
  } catch { return { ...unknownFeatures }; }
}
