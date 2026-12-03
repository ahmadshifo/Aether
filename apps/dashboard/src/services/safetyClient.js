// Member 2: the AI backend's safety and summary endpoints (Vite forwards them to :8002; the login cookie is same-origin).
// - SOS number: GET/PUT /api/v1/settings
// - Camera alerts: GET /api/v1/alerts (dark, frozen, no pictures, phone disconnected, memory down)
// - SOS alerts: GET /api/v1/sos, POST /api/v1/sos/{alert_id}/ack ("I'm on it")
// - Daily summary: GET /api/v1/summary?tz_offset=<minutes>, and the AI paragraph: GET /api/v1/summary/story
// - Phone battery: GET /api/v1/device

// Calls the AI backend's safety routes and throws its error message.
async function request(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin', cache: 'no-store',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined, ...options,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error?.message ?? `Request failed (${response.status}).`);
  }
  return response.json();
}

export const safetyClient = {
  // The number the phone calls after an SOS, or null when none is saved.
  // GET /api/v1/settings: the SOS number. Used by Profile.
  async sosNumber() {
    return (await request('/api/v1/settings')).sos_number;
  },

  // Saves the number (an empty string clears it). Resolves to the cleaned number the phone will dial.
  // PUT /api/v1/settings. Used by Profile.
  async saveSosNumber(number) {
    return (await request('/api/v1/settings', { method: 'PUT', body: JSON.stringify({ sos_number: number }) })).sos_number;
  },

  // This account's SOS alerts from the last 24 hours, unacknowledged first.
  // GET /api/v1/sos. Used by SosAlerts.jsx.
  async alerts() {
    return (await request('/api/v1/sos')).alerts;
  },

  // Problems with the live camera right now, most urgent first (empty when all is well).
  // GET /api/v1/alerts. Used by LiveAlerts.jsx.
  async liveAlerts() {
    return (await request('/api/v1/alerts')).alerts;
  },

  // "I'm on it": stops the alert on every dashboard signed in to this account.
  // POST /api/v1/sos/{id}/ack. Used by SosAlerts.jsx.
  acknowledge(alertId) {
    return request(`/api/v1/sos/${alertId}/ack`, { method: 'POST' });
  },

  // The phone's battery as it last reported it during a session ({battery, charging, updated_at}), or null.
  // GET /api/v1/device. Used by PhoneBattery.jsx.
  async device() {
    return (await request('/api/v1/device')).device;
  },

  // Today's summary in the caregiver's time zone. Removed by mistake when caregiver notes became voice calls.
  // GET /api/v1/summary. Used by DailySummary.jsx.
  summary() {
    return request(`/api/v1/summary?tz_offset=${new Date().getTimezoneOffset()}`);
  },

  // Today written as a short paragraph by the AI, in en / ar / fr: {story, status, written_at}.
  // The server rewrites it only when something new happened, so polling it is cheap.
  // GET /api/v1/summary/story. Used by DailySummary.jsx.
  summaryStory(language) {
    return request(`/api/v1/summary/story?tz_offset=${new Date().getTimezoneOffset()}&language=${encodeURIComponent(language)}`);
  },
};
