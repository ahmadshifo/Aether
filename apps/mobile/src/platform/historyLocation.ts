import { requireOptionalNativeModule } from 'expo';
import type { HistoryLocation } from '../shared/types';
import { areaLabel } from '../storage/historyLocation';

type LocationModule = typeof import('expo-location');
export type LocationStatus = 'idle' | 'ready' | 'permission' | 'servicesOff' | 'unavailable' | 'unresolved';

// Loads expo-location if this build has it.
const load = (): LocationModule | undefined => {
  if (!requireOptionalNativeModule('ExpoLocation')) return;
  try { return require('expo-location') as LocationModule; } catch { return; }
};

const AREA_REUSE_MS = 2 * 60 * 1000;

// Gets the area name to save with a question (Save area in History setting). Used by Account.tsx.
export class HistoryLocationSource {
  private status: LocationStatus = 'idle';
  private listeners = new Set<() => void>();
  private generation = 0;
  // The last area found, reused for AREA_REUSE_MS so a question never waits for GPS when the area is already
  // known (an area label is a street or district, which does not change in two minutes of walking).
  private last?: { value: HistoryLocation; at: number };

  // Cancels a running lookup.
  cancel = () => { this.generation++; };
  constructor(private allowed: () => boolean, private enabled: () => boolean) {}

  // Current status for React.
  getSnapshot = () => this.status;

  // Lets React re-render on changes.
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  // Updates the status.
  private set(status: LocationStatus) {
    if (!this.allowed() || !this.enabled()) return;
    this.status = status; this.listeners.forEach(listener => listener());
  }

  // Asks for location permission.
  async prepare(signal?: AbortSignal) {
    if (!this.allowed() || !this.enabled() || signal?.aborted) return;
    const location = load();
    if (!location) { this.set('unavailable'); return; }
    try {
      let permission = await location.getForegroundPermissionsAsync();
      if (!this.allowed() || !this.enabled() || signal?.aborted) return;
      if (permission.status === 'undetermined' && permission.canAskAgain) permission = await location.requestForegroundPermissionsAsync();
      if (!signal?.aborted) this.set(permission.granted ? 'ready' : 'permission');
    } catch { if (!signal?.aborted) this.set('unresolved'); }
  }

  // One area label for a question, or undefined. A recently found area is returned at once while a fresh
  // lookup refreshes it in the background.
  capture(signal: AbortSignal, timeoutMs = 6000): Promise<HistoryLocation | undefined> {
    if (!this.allowed() || !this.enabled() || signal.aborted) return Promise.resolve(undefined);
    const known = this.last && Date.now() - this.last.at <= AREA_REUSE_MS ? this.last.value : undefined;
    const lookup = this.lookup(signal, known ? 6000 : timeoutMs).then(value => {
      if (value) this.last = { value, at: Date.now() };
      return value;
    });
    return known ? Promise.resolve(known) : lookup;
  }

  // A fresh GPS fix and area name. Used by capture.
  private lookup(signal: AbortSignal, timeoutMs: number): Promise<HistoryLocation | undefined> {
    const generation = this.generation;
    const location = load();
    if (!location) { this.set('unavailable'); return Promise.resolve(undefined); }
    return new Promise(resolve => {
      let finished = false;
      const valid = () => !finished && generation === this.generation && !signal.aborted && this.allowed() && this.enabled();
      const finish = (value?: HistoryLocation) => {
        if (finished) return;
        const keep = valid(); finished = true;
        clearTimeout(timer); signal.removeEventListener('abort', abort);
        resolve(keep ? value : undefined);
      };
      const abort = () => finish();
      const timer = setTimeout(() => { if (valid()) this.set('unresolved'); finish(); }, timeoutMs);
      signal.addEventListener('abort', abort, { once: true });
      void (async () => {
        const permission = await location.getForegroundPermissionsAsync();
        if (!valid()) return;
        if (!permission.granted) { this.set('permission'); return; }
        if (!(await location.hasServicesEnabledAsync())) { if (valid()) this.set('servicesOff'); return; }
        if (!valid()) return;
        // A fresh fix for this question; never reuse another question's area after moving.
        const position = await location.getCurrentPositionAsync({ accuracy: location.Accuracy.Balanced });
        if (!valid()) return;
        const age = Date.now() - position.timestamp, { latitude, longitude, accuracy } = position.coords;
        if (!Number.isFinite(age) || age < -60000 || age > 30000 || !Number.isFinite(latitude) || !Number.isFinite(longitude)
          || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || accuracy == null || accuracy < 0 || accuracy > 2000) {
          this.set('unresolved'); return;
        }
        const addresses = await location.reverseGeocodeAsync({ latitude, longitude });
        if (!valid()) return;
        const label = addresses[0] ? areaLabel(addresses[0]) : '';
        if (!label) { this.set('unresolved'); return; }
        this.set('ready');
        return { label, captured_at: new Date(position.timestamp).toISOString() };
      })().then(finish, () => { if (valid()) this.set('unresolved'); finish(); });
    });
  }
}
