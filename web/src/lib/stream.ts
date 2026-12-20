// The live connection: one EventSource on /api/stream that says what changed (never the data), so a screen asks again for
// what it shows. It resumes by itself after a drop (the browser sends Last-Event-ID), and while it is down the app asks
// every 30 s instead. In E-ink it never opens: the screen shows "Update now" (UX: Four appearances).
import type { StreamMessage } from '../../../shared/api.ts';
import { isEink } from './appearance.ts';

export const STREAM_URL = '/api/stream';
export const POLL_MS = 30_000;
export type StreamState = 'off' | 'connecting' | 'connected' | 'down';

type Listener = (m: StreamMessage | null) => void; // null: "ask again for everything" (after a drop, or by the poll)
const listeners = new Set<Listener>();
const watchers = new Set<() => void>();
let source: EventSource | null = null;
let poll: ReturnType<typeof setInterval> | undefined;
let state: StreamState = 'off';

function set(next: StreamState) { if (state !== next) { state = next; watchers.forEach((f) => f()); } }
const tell = (m: StreamMessage | null) => listeners.forEach((f) => f(m));
function stopPolling() { clearInterval(poll); poll = undefined; }

/** Every message, and `null` when everything should be read again. Returns how to stop listening. */
export function onStream(f: Listener) { listeners.add(f); return () => { listeners.delete(f); }; }
export const streamState = () => state;
export function watchStream(f: () => void) { watchers.add(f); return () => { watchers.delete(f); }; }

/** Opens the connection. Does nothing in E-ink or when it is already open. Returns how to close it. */
export function openStream(): () => void {
  if (source || isEink() || typeof EventSource === 'undefined') return closeStream;
  set('connecting');
  const es = new EventSource(STREAM_URL);
  source = es;
  es.onopen = () => { stopPolling(); set('connected'); tell(null); };
  es.onmessage = (e: MessageEvent<string>) => {
    try { const m = JSON.parse(e.data) as StreamMessage; if (m && typeof m.topic === 'string') tell(m); } catch { /* a line that is not ours */ }
  };
  // The browser reconnects on its own; until it has, ask every 30 s so nothing stays old.
  es.onerror = () => { set('down'); poll ??= setInterval(() => tell(null), POLL_MS); };
  return closeStream;
}

export function closeStream() {
  source?.close(); source = null; stopPolling(); set('off');
}
