// Adapted from mobile/frontend/src/historyRepository.ts at bb54dbd (the PWA, since removed).
// One metadata store; app-private files replace browser Blobs. No legacy import.
import type { Entry, Owner, Photo } from '../shared/types.ts';
import { parseHistoryLocation } from './historyLocation.ts';

// History limits: keep 24 hours, 50 answers, photo size caps.
export const RETENTION_MS = 86400000, MAX_PHOTO = 1500000, MAX_TOTAL = 20000000, MAX_ENTRIES = 50;

// What the History screen shows.
export type HistoryState = { items: Entry[]; loading: boolean; error: boolean; undo: Entry | null };

// Where history is saved (AsyncStorage + files). Real one in nativeStorage.ts.
export interface StorageAdapter {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  collect(key: string, retained: string[]): Promise<void>;
}
const queues = new Map<string, Promise<void>>();

// The storage key for one signed-in account, so accounts never see each other's history.
export const namespace = (owner: Pick<Owner, 'source' | 'userId'>) => {
  if (!owner.source || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(owner.userId)) throw Error('Verified owner required');
  return `aether-history-v1:${encodeURIComponent(owner.source)}:${owner.userId}`;
};

// True for a valid saved photo record.
export function validPhoto(value: unknown): value is Photo {
  const p = value as Photo | null;
  return !!p && typeof p.path === 'string' && /^[a-f\d-]+\.jpg$/i.test(p.path) && Number.isFinite(p.bytes) && p.bytes > 0 && p.bytes <= MAX_PHOTO && Number.isFinite(Date.parse(p.capturedAt));
}

// Drops old, broken or extra entries. Used when loading and saving.
export function boundEntries(value: unknown, now = Date.now(), limit = MAX_ENTRIES): Entry[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>(); let bytes = 0;
  return value.filter((row): row is Entry => {
    if (!row || typeof row.id !== 'string' || seen.has(row.id) || typeof row.sessionId !== 'string' || typeof row.questionId !== 'string'
      || typeof row.question !== 'string' || row.question.length > 4000 || typeof row.answer !== 'string' || row.answer.length > 32000
      || !['en', 'ar', 'fr'].includes(row.language) || !['speech', 'typed'].includes(row.input) || row.provenance !== 'server'
      || typeof row.uncertain !== 'boolean' || !Array.isArray(row.evidenceFrameIds) || row.evidenceFrameIds.length > 100 || !row.evidenceFrameIds.every((id: unknown) => typeof id === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id))
      || !Number.isFinite(Date.parse(row.createdAt)) || now - Date.parse(row.createdAt) >= RETENTION_MS || Date.parse(row.createdAt) > now + 60000) return false;
    seen.add(row.id); return true;
  }).slice(0, limit).map(row => {
    const photo = validPhoto(row.photo) && bytes + row.photo.bytes <= MAX_TOTAL ? row.photo : undefined;
    if (photo) bytes += photo.bytes;
    // Explicit fields exclude unknown payloads/credentials/prototypes.
    const location = parseHistoryLocation(row.location);
    return { id: row.id, sessionId: row.sessionId, questionId: row.questionId, question: row.question, answer: row.answer,
      language: row.language, createdAt: row.createdAt, provenance: 'server', input: row.input, ...(photo ? { photo } : {}),
      uncertain: row.uncertain, evidenceFrameIds: [...new Set(row.evidenceFrameIds)], ...(location ? { location } : {}) };
  });
}
// Server rows use question_id as their UI id; live answers originally had a different id.
// Keep the local id, input method and photo while taking canonical answer fields from the server.
// Combines server answers with this phone's copies (keeps local photos). Used by historySync.ts.
export function mergeHistory(remote: Entry[], local: Entry[]): Entry[] {
  const entries = new Map(local.map(entry => [entry.questionId, entry]));
  for (const entry of remote) {
    const cached = entries.get(entry.questionId);
    entries.set(entry.questionId, { ...cached, ...entry, location: entry.location, id: cached?.id ?? entry.id, input: cached?.input ?? entry.input, ...(cached?.photo ? { photo: cached.photo } : {}) });
  }
  return boundEntries([...entries.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.questionId.localeCompare(a.questionId)), Date.now(), Number.MAX_SAFE_INTEGER);
}

// ---------- the history store ----------

// This phone's saved questions and answers for one account. Made in Account.tsx; shown by HistoryScreen.tsx.
export class HistoryRepository {
  readonly key: string;
  readonly ready: Promise<void>;
  private state: HistoryState = { items: [], loading: true, error: false, undo: null };
  private listeners = new Set<() => void>();
  private journal: ((items: Entry[]) => Entry[])[] = [];
  private disposed = false;
  private revision = 0;
  private undoPosition?: { index: number; before?: string; after?: string };
  private queue = Promise.resolve();
  private storage: StorageAdapter;
  constructor(readonly owner: Owner, storage: StorageAdapter, private allowed: () => boolean) {
    if (!allowed()) throw Error('Identity locked');
    this.key = namespace(owner); this.storage = storage;
    this.ready = this.hydrate();
  }

  // Current state for React.
  getSnapshot = () => this.state;

  // Lets React re-render on changes.
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };

  // Updates the state and tells listeners.
  private publish(partial: Partial<HistoryState>) { if (this.disposed) return; this.state = { ...this.state, ...partial }; this.listeners.forEach(fn => fn()); }

  // Loads saved history when the store starts.
  private async hydrate() {
    let items: Entry[] = [], error = false;
    try {
      await queues.get(this.key);
      if (this.disposed || !this.allowed()) return;
      const raw = await this.storage.read(this.key);
      if (raw) { const data = JSON.parse(raw); if (!data || !Array.isArray(data.items) || !Number.isFinite(data.revision)) throw Error('Corrupt metadata'); items = boundEntries(data.items); this.revision = data.revision; }
    } catch { error = true; }
    if (this.disposed || !this.allowed()) return;
    this.journal.forEach(op => { items = op(items); }); this.journal = [];
    this.publish({ items: boundEntries(items), loading: false, error });
    // Corrupt/unreadable stores are never overwritten automatically.
    if (!error) this.persist();
  }

  // Saves the list and deletes unused photo files.
  private persist() {
    const snapshot = { revision: ++this.revision, items: this.state.items };
    const keep = [...snapshot.items, ...(this.state.undo ? [this.state.undo] : [])].flatMap(x => x.photo ? [x.photo.path] : []);
    this.queue = (queues.get(this.key) ?? Promise.resolve()).then(async () => {
      try {
        await this.storage.write(this.key, JSON.stringify(snapshot));
        await this.storage.collect(this.key, keep);
      } catch { this.publish({ error: true }); }
    });
    queues.set(this.key, this.queue);
    const last = this.queue; void last.then(() => { if (queues.get(this.key) === last) queues.delete(this.key); });
  }
  private mutate(op: (items: Entry[]) => Entry[]) {
    if (this.disposed || !this.allowed()) return;
    if (this.state.loading) this.journal.push(op);
    this.publish({ items: boundEntries(op(this.state.items)) });
    if (!this.state.loading) this.persist();
  }

  // Adds or replaces one answer. Called after each answer (controller.ts).
  upsert(entry: Entry) { this.mutate(items => [entry, ...items.filter(x => x.id !== entry.id && x.questionId !== entry.questionId)]); }

  // Merges server answers in. Used by historySync.ts.
  merge(entries: Entry[]) { this.mutate(items => mergeHistory(entries, items)); }

  // Removes one answer (with undo).
  remove(id: string) {
    if (!this.allowed() || this.disposed || this.state.loading) return;
    const index = this.state.items.findIndex(x => x.id === id); if (index < 0) return;
    this.undoPosition = { index, before: this.state.items[index + 1]?.id, after: this.state.items[index - 1]?.id };
    this.publish({ undo: this.state.items[index] });
    this.mutate(items => items.filter(x => x.id !== id));
  }

  // Undo the last remove.
  restore() {
    if (!this.allowed() || this.disposed) return;
    const item = this.state.undo, position = this.undoPosition;
    this.publish({ undo: null }); this.undoPosition = undefined;
    if (!item || !position) return;
    this.mutate(items => {
      const next = items.filter(x => x.id !== item.id && x.questionId !== item.questionId);
      const before = next.findIndex(x => x.id === position.before), after = next.findIndex(x => x.id === position.after);
      next.splice(before >= 0 ? before : after >= 0 ? after + 1 : Math.min(position.index, next.length), 0, item); return next;
    });
  }

  // Hides the undo message.
  dismissUndo() { if (!this.allowed() || this.disposed) return; this.publish({ undo: null }); this.undoPosition = undefined; if (!this.state.loading) this.persist(); }

  // Deletes everything on this phone. Used by historySync.clear and Settings.
  clear() { if (!this.allowed() || this.disposed) return; this.publish({ undo: null }); this.undoPosition = undefined; this.mutate(() => []); }

  // Drops answers older than 24 hours (runs every 30 s).
  expire() {
    if (!this.allowed() || this.disposed) return;
    if (this.state.undo && !boundEntries([this.state.undo]).length) this.dismissUndo();
    if (boundEntries(this.state.items).length !== this.state.items.length) this.mutate(items => items);
  }

  // Resolves when loading and saving are done (tests).
  async settled() { await this.ready; await this.queue; }

  // Stops the store when the account signs out.
  dispose() { this.disposed = true; this.listeners.clear(); this.journal = []; this.state = { items: [], loading: false, error: false, undo: null }; }
}

// ---------- helpers for the History screen ----------

// Today / yesterday / earlier heading for an answer.
export function dateGroup(item: Entry, now = new Date()): 'today' | 'yesterday' | 'earlier' {
  const date = new Date(item.createdAt), yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  const same = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  return same(date, now) ? 'today' : same(date, yesterday) ? 'yesterday' : 'earlier';
}

// Filters answers by search words.
export function searchHistory(items: Entry[], query: string) {
  const normalize = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase().trim();
  return items.filter(row => normalize(`${row.question} ${row.answer} ${row.location?.label ?? ''}`).includes(normalize(query)));
}
