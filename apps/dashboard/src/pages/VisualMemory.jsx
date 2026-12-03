// Member 2: saved scenes fanned as playing cards, newest first, searchable by caption, read text and objects.
// Similar frames of one scene (saved every 2 s, same description) are one card; the detail view shows them all.
// Data: the signed-in account's camera sessions of the last 24 hours (AI backend), and each session's saved
// frames and images from Member 3's API. Captions, read text and objects come from Member 3's frame analysis,
// (captions from Gemini; text reading is off until a free OCR is added). Empty fields say what is missing.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { PlayingCards, Segmented } from '../components/ui/index.js';
import { Icon, PageHeader, formatDate, formatTime } from '../components/ui.jsx';
import { memoryClient } from '../services/memoryClient.js';
import { groupScenes, sceneOf } from '../services/scenes.js';

// Same windows as the search modes in api-v1.yaml, counted back from the newest saved frame.
const RANGES = [
  { value: 'latest', label: 'Latest', seconds: 10 },
  { value: 'recent', label: 'Last 2 min', seconds: 120 },
  { value: 'history', label: 'Whole day', seconds: Infinity },
];
const HAND_SIZE = 7;
const NO_CAPTION = 'Not described yet';
const NO_TEXT = 'No text read yet.';
const NO_OBJECTS = 'No objects listed yet.';

// A frame's caption, or a placeholder.
const describe = (frame) => frame.caption || NO_CAPTION;

// Every word must appear in the description, the read text or the objects.
// True if the frame's caption, objects or read text contain the search words.
function matches(frame, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = [describe(frame), frame.ocr_text, ...frame.objects].join(' ').toLowerCase();
  return words.every((word) => haystack.includes(word));
}

// A saved frame's image (faces already blurred).
function FrameImage({ frame, alt = '' }) {
  return (
    <img src={memoryClient.imageUrl(frame.frame_id)} alt={alt} loading="lazy" draggable={false}
      style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }} />
  );
}

// "12:01:04" or "12:01:04 – 12:01:20" for a scene.
function sceneTime(scene) {
  return scene.frames.length > 1 ? `${formatTime(scene.oldest)} – ${formatTime(scene.newest)}` : formatTime(scene.newest);
}

// One scene card in the hand: its newest frame, the time and how many frames it holds.
function Card({ scene }) {
  const many = scene.frames.length > 1;
  return (
    <>
      <span className="card-corner"><span>{formatTime(scene.newest)}</span><span>{many ? `×${scene.frames.length}` : scene.ocr_text ? 'TXT' : 'IMG'}</span></span>
      <span className="card-art"><FrameImage frame={scene.frames[0]} /></span>
      <span className="card-caption">{describe(scene)}</span>
    </>
  );
}

// ---------- page ----------

// Visual memory page (/memory): saved frames, search, and one frame in detail.
export default function VisualMemory() {
  const { frameId } = useParams();
  const [query, setQuery] = useState('');
  const [range, setRange] = useState('history');
  // The selected scene (its id is its newest frame) and the frame shown large inside it.
  const [selectedId, setSelectedId] = useState(null);
  const [shownId, setShownId] = useState(frameId ?? null);
  const [state, setState] = useState({ loading: true, error: null, frames: [] });

  const load = useCallback(async () => {
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      setState({ loading: false, error: null, frames: await memoryClient.recentFrames() });
    } catch (error) {
      setState({ loading: false, error: error.message, frames: [] });
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const { frames } = state;
  const results = useMemo(() => {
    if (!frames.length) return [];
    const newest = Date.parse(frames[0].captured_at);
    const { seconds } = RANGES.find((option) => option.value === range);
    return frames.filter((frame) => newest - Date.parse(frame.captured_at) <= seconds * 1000)
      .filter((frame) => matches(frame, query));
  }, [frames, query, range]);

  const scenes = useMemo(() => groupScenes(results), [results]);
  // A link to one frame (/memory/<frame_id>) opens the scene that holds it.
  const selected = scenes.find((scene) => scene.id === selectedId) ?? sceneOf(scenes, shownId) ?? scenes[0];
  const shown = selected?.frames.find((frame) => frame.frame_id === shownId) ?? selected?.frames[0];
  // Up to 7 cards in the hand, kept around the selected scene.
  const at = Math.max(0, scenes.indexOf(selected));
  const start = Math.min(Math.max(0, at - Math.floor(HAND_SIZE / 2)), Math.max(0, scenes.length - HAND_SIZE));
  const hand = scenes.slice(start, start + HAND_SIZE);

  // Opens a scene (from the hand or the arrows), showing its newest frame.
  const choose = (id) => { setSelectedId(id); setShownId(null); };
  // Previous / next scene in the detail view.
  const step = (direction) => {
    if (!scenes.length) return;
    choose(scenes[(at + direction + scenes.length) % scenes.length].id);
  };
  const count = state.loading ? 'Loading…'
    : `${scenes.length > HAND_SIZE ? `Showing ${HAND_SIZE} of ${scenes.length}` : scenes.length} scene${scenes.length === 1 ? '' : 's'} · ${results.length} of ${frames.length} frames`;

  let empty = null;
  if (state.error) {
    empty = (
      <div className="empty" role="alert">
        <p>Couldn't load your saved frames: {state.error}</p>
        <button type="button" className="btn" onClick={load}>Try again</button>
      </div>
    );
  } else if (!state.loading && !frames.length) {
    empty = <p className="empty">No saved frames yet. Frames are saved when the assistant answers a question, and now and then while your phone streams. They're deleted after 24 hours.</p>;
  } else if (!state.loading && !results.length) {
    empty = <p className="empty">Nothing in memory matches “{query}”.</p>;
  }

  return (
    <>
      <PageHeader eyebrow="Memory / Saved frames" title="Visual memory" subtitle="Thumb through the scenes the camera kept today." />

      <div className="card search-bar" role="search">
        <Icon name="search" />
        <label htmlFor="memory-search" className="sr-only">Search saved frames</label>
        <input id="memory-search" className="search-input" type="search" value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search descriptions, objects or sign text" />
        <Segmented label="Time range" options={RANGES} value={range} onChange={setRange} />
      </div>

      <section className="card section section-tight" aria-labelledby="hand-title" aria-busy={state.loading}>
        <div className="card-head">
          <div>
            <h2 id="hand-title" className="card-title">Saved moments</h2>
            <span className="label" aria-live="polite">{count}</span>
          </div>
          <div className="btn-row">
            <button type="button" className="btn" onClick={load} disabled={state.loading}>Refresh</button>
            <button type="button" className="btn btn-icon" aria-label="Previous scene" onClick={() => step(-1)} disabled={!scenes.length}>
              <Icon name="left" size={16} strokeWidth="2" />
            </button>
            <button type="button" className="btn btn-icon" aria-label="Next scene" onClick={() => step(1)} disabled={!scenes.length}>
              <Icon name="right" size={16} strokeWidth="2" />
            </button>
          </div>
        </div>
        {empty ?? (scenes.length > 0 && (
          <PlayingCards items={hand} selectedId={selected.id} onSelect={choose} label="Saved scenes"
            getId={(scene) => scene.id}
            getLabel={(scene) => `Scene ${sceneTime(scene)}, ${scene.frames.length} frame${scene.frames.length === 1 ? '' : 's'}: ${describe(scene)}`}
            renderCard={(scene) => <Card scene={scene} />} />
        ))}
      </section>

      {selected && shown && (
        <section className="card frame-detail" aria-labelledby="frame-title">
          <div className="frame-detail-media">
            <span className="frame-detail-stage">
              <FrameImage frame={shown} alt={`Saved frame from ${formatTime(shown.captured_at)} (faces blurred)`} />
            </span>
            {selected.frames.length > 1 && (
              <ul className="scene-strip" aria-label={`The ${selected.frames.length} frames of this scene`}>
                {selected.frames.map((frame) => (
                  <li key={frame.frame_id}>
                    <button type="button" className="scene-thumb" aria-pressed={frame.frame_id === shown.frame_id}
                      aria-label={`Show frame ${formatTime(frame.captured_at)}`} onClick={() => setShownId(frame.frame_id)}>
                      <FrameImage frame={frame} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="frame-detail-body">
            <span className="label">
              {selected.frames.length > 1 ? `Scene · ${sceneTime(selected)} · ${selected.frames.length} frames` : `Selected frame · ${formatTime(shown.captured_at)}`}
            </span>
            <h2 id="frame-title" className="card-title">{describe(selected)}</h2>
            <span className="label">Text recognized</span>
            {selected.ocr_text
              ? <span className="chip-ink">{selected.ocr_text}</span>
              : <p className="muted">{NO_TEXT}</p>}
            <span className="label">Detected objects</span>
            {selected.objects.length
              ? <ul className="chips">{selected.objects.map((object) => <li key={object} className="chip">{object}</li>)}</ul>
              : <p className="muted">{NO_OBJECTS}</p>}
            <span className="label frame-detail-foot">{formatDate(shown.captured_at)} · deleted after 24 h</span>
          </div>
        </section>
      )}
    </>
  );
}
