// Member 2: "Today" card on the Overview page: questions, unsure answers, main topic, camera time, SOS alerts,
// and a small bar chart of questions per hour. Counted by the AI backend in this browser's time zone.
import { useCallback, useEffect, useState } from 'react';
import { safetyClient } from '../services/safetyClient.js';

const REFRESH_MS = 60000;
const TOPIC = { reading: 'reading signs and text', finding: 'finding things', safety: 'checking the way',
  describing: 'describing what’s in front', other: 'other questions' };

// "1 h 5 min" from minutes.
function minutes(total) {
  const hours = Math.floor(total / 60);
  return hours ? `${hours} h ${total % 60} min` : `${total} min`;
}

// One sentence a caregiver can read at a glance.
// The summary sentence at the top of the card. Tested on its own.
export function summarySentence(day) {
  if (!day.questions) return day.camera_minutes ? `No questions yet today. The camera was on for ${minutes(day.camera_minutes)}.` : 'No activity yet today.';
  const parts = [`${day.questions} question${day.questions === 1 ? '' : 's'} today`];
  if (day.main_topic) parts.push(`mostly ${TOPIC[day.main_topic]}`);
  let text = `${parts.join(', ')}.`;
  if (day.unsure_answers) text += ` ${day.unsure_answers} answer${day.unsure_answers === 1 ? ' was' : 's were'} unsure.`;
  if (day.camera_minutes) text += ` Camera on for ${minutes(day.camera_minutes)}.`;
  return text;
}

const STORY_LANGUAGES = [['en', 'EN', 'English'], ['ar', 'AR', 'Arabic'], ['fr', 'FR', 'French']];
const STORY_KEY = 'aether.storyLanguage';
const STORY_NOTE = {
  quota: "The AI's daily limit is reached, so today's paragraph can't be written right now.",
  no_ai: 'No AI key is set, so today can only be shown as numbers.',
  failed: "The AI couldn't write today's paragraph. It will try again in a minute.",
};

// The caregiver's chosen paragraph language, remembered in this browser only.
function savedLanguage() {
  try { const value = window.localStorage.getItem(STORY_KEY); return ['en', 'ar', 'fr'].includes(value) ? value : 'en'; }
  catch { return 'en'; }
}

// "Today, in words": the AI-written paragraph (GET /api/v1/summary/story). Used by DailySummary.
function DayStory({ refreshKey }) {
  const [language, setLanguage] = useState(savedLanguage);
  const [state, setState] = useState({ loading: true, language: null, story: null, status: null, writtenAt: null, error: null });

  useEffect(() => {
    let live = true;
    // A paragraph in another language is hidden while the new one loads (never shown with the wrong direction).
    setState((current) => ({ ...current, loading: true, ...(current.language === language ? {} : { story: null, status: null }) }));
    safetyClient.summaryStory(language)
      .then((body) => live && setState({ loading: false, language, story: body.story, status: body.status, writtenAt: body.written_at, error: null }))
      .catch((error) => live && setState((current) => ({ ...current, loading: false, error: error.message })));
    return () => { live = false; };
  }, [language, refreshKey]);

  // Switches the paragraph language and remembers it.
  function choose(next) {
    setLanguage(next);
    try { window.localStorage.setItem(STORY_KEY, next); } catch { /* Private window: just not remembered. */ }
  }

  const written = state.writtenAt ? new Date(state.writtenAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  return (
    <div className="inset story" aria-live="polite" aria-busy={state.loading}>
      <div className="story-head">
        <span className="label">Today, in words</span>
        <div className="segmented" role="group" aria-label="Paragraph language">
          {STORY_LANGUAGES.map(([code, short, name]) => (
            <button key={code} type="button" aria-pressed={language === code} aria-label={name} onClick={() => choose(code)}>{short}</button>
          ))}
        </div>
      </div>
      {state.story
        ? <p className="story-text" lang={state.language} dir={state.language === 'ar' ? 'rtl' : 'ltr'}>{state.story}</p>
        : <p className="sub">{state.error ? `Couldn't load the paragraph: ${state.error}`
          : STORY_NOTE[state.status] ?? 'Writing today’s paragraph…'}</p>}
      {state.story && state.status !== 'empty' && (
        <p className="story-meta">Written by AI from today's questions and saved pictures{written ? ` · ${written}` : ''}. It can be wrong.</p>
      )}
    </div>
  );
}

// Daily summary card on Overview (GET /api/v1/summary).
export default function DailySummary() {
  const [state, setState] = useState({ loading: true, error: null, day: null });

  const load = useCallback(async () => {
    try { setState({ loading: false, error: null, day: await safetyClient.summary() }); }
    catch (error) { setState((current) => ({ ...current, loading: false, error: error.message })); }
  }, []);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const { day } = state;
  const peak = day ? Math.max(1, ...day.questions_per_hour) : 1;
  return (
    <section className="card section section-tight" aria-labelledby="today-title" aria-busy={state.loading}>
      <div className="card-head">
        <h2 id="today-title" className="card-title">Today</h2>
        {day?.sos_alerts > 0 && <span className="pill pill-danger">{day.sos_alerts} SOS</span>}
      </div>
      {state.error && !day && <p className="sub" role="alert">Couldn't load today's summary: {state.error}</p>}
      {state.loading && !day && <p className="sub">Loading today's summary…</p>}
      {day && (
        <>
          <p className="summary-sentence">{summarySentence(day)}</p>
          <DayStory refreshKey={`${day.questions}-${day.sessions}-${day.sos_alerts}-${day.camera_minutes}`} />
          <dl className="summary-stats">
            <div className="inset"><dt className="label">Questions</dt><dd>{day.questions}</dd></div>
            <div className="inset"><dt className="label">Unsure</dt><dd>{day.unsure_answers}</dd></div>
            <div className="inset"><dt className="label">Camera on</dt><dd>{minutes(day.camera_minutes)}</dd></div>
            <div className="inset"><dt className="label">Sessions</dt><dd>{day.sessions}</dd></div>
          </dl>
          <div className="summary-chart" role="img"
            aria-label={day.questions ? `Questions per hour; busiest at ${day.busiest_hour}:00` : 'No questions per hour yet'}>
            {day.questions_per_hour.map((count, hour) => (
              <span key={hour} className="summary-bar" title={`${hour}:00 · ${count} question${count === 1 ? '' : 's'}`}
                style={{ height: `${Math.max(4, (count / peak) * 100)}%`, opacity: count ? 1 : 0.25 }} />
            ))}
          </div>
          <div className="summary-axis" aria-hidden="true"><span>0:00</span><span>12:00</span><span>23:00</span></div>
        </>
      )}
    </section>
  );
}
