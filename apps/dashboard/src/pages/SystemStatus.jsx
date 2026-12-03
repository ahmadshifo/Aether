// Session ticket, health of the three services, where answers come from, ending the session and the ground rules.
import { useState } from 'react';
import { HoldToConfirm, LogoTraceLoader, Selector, Ticket } from '../components/ui/index.js';
import { Icon, PageHeader, StatusPill, formatShortTime } from '../components/ui.jsx';
import { useStatus } from '../components/useBackend.js';
import { assistantClient } from '../services/assistantClient.js';
import LiveAlerts from '../components/LiveAlerts.jsx';

const SERVICES = [
  {
    key: 'streaming', name: 'Live video',
    description: 'Sends the phone camera here, live.',
  },
  {
    key: 'multimedia', name: 'Memory',
    description: 'Keeps sharp frames, reads text, finds objects.',
  },
  {
    key: 'ai', name: 'Assistant',
    description: 'Answers from what was seen, in English, Arabic and French.',
  },
];

// Same modes as /api/v1/search.
const SOURCES = [
  { value: 'latest', label: 'Right now', description: 'Only what the camera saw in the last 10 seconds' },
  { value: 'recent', label: 'Last 2 minutes', description: 'Good for “what did I just pass?”' },
  { value: 'history', label: 'Whole session', description: 'Searches every frame kept today' },
];

const RULES = [
  ['clock', 'Frames and question history are deleted after 24 hours.'],
  ['eye', 'No face recognition. Faces are blurred before any frame is kept or sent to an AI service.'],
  ['alert', 'The assistant never says a place is safe and admits when it is not sure.'],
  ['key', 'Provider API keys stay on the backend services, never in this dashboard.'],
];

// ---------- page ----------

// System status page (/status): session ticket, alerts, services, delete history, rules.
export default function SystemStatus() {
  const [source, setSource] = useState('recent');
  const [checkKey, setCheckKey] = useState(0);
  const { status, details, liveSession, checking, check: recheck } = useStatus();
  const online = SERVICES.filter((service) => status[service.key] === 'online').length;
  const [cleared, setCleared] = useState({ key: 0, text: '', error: '' });
  // Deletes this session's questions and answers for real. Its frames expire on their own after 24 hours,
  // and only the phone can stop its camera, so the card says so instead of pretending.
  // Deletes this session's questions and answers (hold button).
  const clearSession = async () => {
    const sessionId = liveSession?.session_id;
    if (!sessionId) return;
    try {
      const { deleted } = await assistantClient.deleteQuestions({ sessionId });
      setCleared((c) => ({ key: c.key + 1, text: `Deleted ${deleted} question${deleted === 1 ? '' : 's'} from this session.`, error: '' }));
    } catch (error) {
      setCleared((c) => ({ key: c.key + 1, text: '', error: error.message }));
    }
  };

  // Check again button.
  const check = () => {
    setCheckKey((n) => n + 1);
    recheck();
  };

  return (
    <>
      <PageHeader eyebrow="Monitoring / System status" title="System status"
        subtitle="This session, the services behind it, and the rules it follows." />

      {liveSession ? (
        <Ticket id={liveSession.session_id} facts={[
          ['Started', `${formatShortTime(liveSession.started_at)} UTC`],
          ['Video', liveSession.streaming === false ? 'Not reaching server' : 'Streaming'],
          ['Languages', 'EN · AR · FR'],
          ['Kept for', '24 hours'],
        ]} />
      ) : (
        <section className="card section section-tight" aria-label="Session">
          <p className="sub">No live session. Press Start in the Aether app to begin one.</p>
        </section>
      )}

      <section className="card section section-tight" aria-labelledby="alerts-title">
        <h2 id="alerts-title" className="card-title">Camera alerts</h2>
        <LiveAlerts list />
      </section>

      <div className="grid grid-status">
        <section className="card section section-tight" aria-labelledby="svc-title">
          <div className="card-head">
            <span className="with-icon">
              <LogoTraceLoader runKey={checkKey} />
              <h2 id="svc-title" className="card-title">Services · {online} / {SERVICES.length} online</h2>
            </span>
            <button type="button" className="btn" onClick={check} disabled={checking}>
              {checking ? 'Checking…' : 'Check again'}
            </button>
          </div>
          <ul className="list" aria-live="polite">
            {SERVICES.map((service) => (
              <li key={service.key} className="service-full inset">
                <span>
                  <strong>{service.name}</strong>
                  <span className="service-desc">{details[service.key] ?? service.description}</span>
                </span>
                <StatusPill status={status[service.key]} />
              </li>
            ))}
          </ul>
        </section>

        <div className="stack">
          <section className="card section section-tight" aria-labelledby="src-title">
            <h2 id="src-title" className="card-title">Where answers come from</h2>
            <Selector label="Answer source" labelledBy="src-title" options={SOURCES} value={source} onChange={setSource} />
          </section>

          <section className="card section section-tight" aria-labelledby="end-title">
            <h2 id="end-title" className="card-title">Delete this session’s history</h2>
            <p className="sub">Deletes the questions and answers from this session. Its frames are deleted
              automatically after 24 hours. To stop the camera, press Stop in the Aether app.</p>
            {cleared.text && <p className="sub" aria-live="polite">{cleared.text}</p>}
            {cleared.error && <p className="form-error" role="alert"><Icon name="alert" size={16} />{cleared.error}</p>}
            {liveSession ? (
              <HoldToConfirm key={cleared.key} label="Hold to delete history" doneLabel="Deleting…" finalLabel="History deleted"
                undoMessage={(seconds) => `This session’s history will be deleted. Undo in ${seconds} s`} onCommit={clearSession} />
            ) : <p className="sub">No live session.</p>}
          </section>
        </div>
      </div>

      <section className="card section section-tight" aria-labelledby="rules-title">
        <h2 id="rules-title" className="card-title">Ground rules</h2>
        <ul className="list">
          {RULES.map(([icon, text]) => (
            <li key={text} className="rule inset"><Icon name={icon} size={16} />{text}</li>
          ))}
        </ul>
      </section>
    </>
  );
}
