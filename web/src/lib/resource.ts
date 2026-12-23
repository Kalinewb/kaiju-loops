// Reading from the server without a library: a cache keyed by URL. A stream message marks the entries that listen to its
// topic stale, and the ones on screen read again at once, keeping the old data meanwhile so nothing flashes empty.
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { StreamMessage } from '../../../shared/api.ts';
import { bothWords, getUrl, mutations } from './api.ts';
import { onStream } from './stream.ts';

type Topic = StreamMessage['topic'];
/** Both wordings of a failed read. */
type Problem = ReturnType<typeof bothWords>;
interface Entry { data?: unknown; error?: string; problem?: Problem; loaded: boolean; loading: boolean; stale: boolean; at: number; topics: Set<Topic>; views: number; seq: number; reading?: Promise<boolean>; waiting: { after: number; heard: () => void }[]; snap: Snapshot<unknown> }
export type ResourceState = 'loading' | 'error' | 'empty' | 'ready';
export interface Snapshot<T> { state: ResourceState; data: T | undefined; error: string | null; problem: Problem | null; refreshing: boolean; updatedAt: number | null }

const entries = new Map<string, Entry>();
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** Nothing to show: no data, an empty list, or an empty object. */
export const isEmptyData = (d: unknown) => d == null || (Array.isArray(d) ? d.length === 0 : typeof d === 'object' && Object.keys(d as object).length === 0);

function snapshot(e: Entry): Snapshot<unknown> {
  const state: ResourceState = !e.loaded ? (e.error ? 'error' : 'loading') : isEmptyData(e.data) ? 'empty' : 'ready';
  const s = e.snap;
  if (s.state === state && s.data === e.data && s.error === (e.error ?? null) && s.problem === (e.problem ?? null) && s.refreshing === e.loading && s.updatedAt === (e.loaded ? e.at : null)) return s;
  return (e.snap = { state, data: e.data, error: e.error ?? null, problem: e.problem ?? null, refreshing: e.loading, updatedAt: e.loaded ? e.at : null });
}
const entry = (url: string): Entry => {
  let e = entries.get(url);
  if (!e) { e = { loaded: false, loading: false, stale: true, at: 0, topics: new Set(), views: 0, seq: 0, waiting: [], snap: { state: 'loading', data: undefined, error: null, problem: null, refreshing: false, updatedAt: null } }; entries.set(url, e); }
  return e;
};

/** Resolves when the newest read of `url` has ended, also when this one was overtaken by it, with whether that read worked. */
function load(url: string): Promise<boolean> {
  const e = entry(url);
  return (e.reading = read(url, e, ++e.seq));
}
async function read(url: string, e: Entry, mine: number): Promise<boolean> {
  e.loading = true; e.stale = false; emit();
  try { const data = await getUrl(url); if (mine === e.seq) { e.data = data; e.error = undefined; e.problem = undefined; e.loaded = true; e.at = Date.now(); } }
  catch (x) {
    if (mine === e.seq) {
      e.error = (x as Error).message;
      const words = bothWords(x); // the same two texts keep the same object, so the snapshot does not change for them
      if (words.plain !== e.problem?.plain || words.tech !== e.problem.tech) e.problem = words;
      if (!e.loaded) e.data = undefined;
    }
  }
  if (mine !== e.seq) return e.reading!;
  e.loading = false; snapshot(e); emit();
  if (e.error !== undefined) return false;
  const heard = e.waiting.filter((w) => mine > w.after);
  e.waiting = e.waiting.filter((w) => mine <= w.after);
  heard.forEach((w) => w.heard());
  return true;
}

/** Calls `heard` once, when a read of `url` that begins from now on has worked, for whatever reason it was made. */
function onNextGoodRead(url: string, heard: () => void) {
  const e = entry(url);
  e.waiting.push({ after: e.seq, heard });
}

/** Marks entries stale and reads the ones that are on screen again. `topic` omitted: every entry (after a drop, or "Update now"). */
export function markStale(topic?: Topic) {
  for (const [url, e] of entries) {
    if (topic && !e.topics.has(topic)) continue;
    e.stale = true;
    if (e.views > 0) void load(url);
  }
}
/** "Update now": read everything on screen again. */
export const refreshAll = () => markStale();

onStream((m) => markStale(m?.topic));
mutations.subs.add(() => markStale());

/** Reads `url` (for example "/api/now") and keeps it up to date while `topics` are announced on the stream. `url` null: not asked yet. */
export function useResource<T>(url: string | null, topics: readonly Topic[] = []): Snapshot<T> & { reload: () => Promise<boolean>; onNextGoodRead: (heard: () => void) => void } {
  const topicKey = topics.join(',');
  const snap = useSyncExternalStore(subscribe, () => (url ? snapshot(entry(url)) : IDLE), () => IDLE) as Snapshot<T>;
  useEffect(() => {
    if (!url) return;
    const e = entry(url);
    topicKey.split(',').filter(Boolean).forEach((t) => e.topics.add(t as Topic));
    // Coming back to a failed read asks once more: the fault may be over. The old failure stays on screen meanwhile, and only
    // the first viewer asks, so another failure is not asked about again while it is shown.
    const failedAway = e.views === 0 && e.error !== undefined;
    e.views++;
    emit();
    if ((e.stale || failedAway) && !e.loading) void load(url);
    return () => { e.views--; emit(); };
  }, [url, topicKey]);
  const reload = useCallback(() => (url ? load(url) : Promise.resolve(false)), [url]);
  const nextGood = useCallback((heard: () => void) => { if (url) onNextGoodRead(url, heard); }, [url]);
  return { ...snap, reload, onNextGoodRead: nextGood };
}
const IDLE: Snapshot<unknown> = { state: 'loading', data: undefined, error: null, problem: null, refreshing: false, updatedAt: null };

/** When the oldest answer now on the screen was read; null when nothing on the screen has been read. A failed read keeps the old time. */
function oldestShownRead(): number | null {
  let oldest: number | null = null;
  for (const e of entries.values()) if (e.views > 0 && e.loaded && (oldest === null || e.at < oldest)) oldest = e.at;
  return oldest;
}
export const useOldestShownRead = () => useSyncExternalStore(subscribe, oldestShownRead, () => null);

/** Whether a read that belongs to the screen now is still running. A read of a screen that was left does not count. */
function shownReadRunning(): boolean {
  for (const e of entries.values()) if (e.views > 0 && e.loading) return true;
  return false;
}
export const useShownReadRunning = () => useSyncExternalStore(subscribe, shownReadRunning, () => false);

/** For tests: forget everything that was read. */
export function clearResources() { entries.clear(); emit(); }
