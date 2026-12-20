// Live updates. The server says what changed (never the data) and the screens ask again for what they show.
// One connection carries the messages as server-sent events; an id on each lets a dropped connection pick up
// where it stopped, from a short backlog kept in memory.
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { StreamMessage } from '../shared/api.ts';

export interface StreamEvent { id: number; message: StreamMessage }

/** Every kind of message, for a reader that missed more than the backlog holds and must ask for everything again. */
const EVERY_TOPIC: StreamMessage['topic'][] = ['tasks', 'questions', 'events', 'loops', 'machines', 'providers', 'plan', 'prefs'];

/** How long a connection may be quiet before a comment line keeps it open. */
export const KEEPALIVE_MS = 25_000;
/** How many messages are kept for a reader that reconnects. */
export const BACKLOG = 200;
/** A reader that falls this far behind is cut off; it reconnects and resumes from its last id. */
const MAX_PENDING = 500;

export interface HubOptions {
  backlog?: number;
  keepaliveMs?: number;
  /** The id before the first message. Ids rise from here, and the default is the time, so they also rise across restarts. */
  firstId?: number;
}

export class Hub {
  readonly keepaliveMs: number;
  private readonly keep: number;
  private id: number;
  private log: StreamEvent[] = [];
  private readers = new Set<(e: StreamEvent) => void>();

  constructor(o: HubOptions = {}) {
    this.keepaliveMs = o.keepaliveMs ?? KEEPALIVE_MS;
    this.keep = o.backlog ?? BACKLOG;
    this.id = o.firstId ?? Date.now();
  }

  /** Tells every connected screen. Returns the message's id. */
  publish(message: StreamMessage): number {
    const event = { id: ++this.id, message };
    this.log.push(event);
    if (this.log.length > this.keep) this.log.splice(0, this.log.length - this.keep);
    for (const read of this.readers) read(event);
    return event.id;
  }

  get lastId(): number { return this.id; }
  get readerCount(): number { return this.readers.size; }

  subscribe(read: (e: StreamEvent) => void): () => void {
    this.readers.add(read);
    return () => { this.readers.delete(read); };
  }

  /**
   * What a reader missed after `lastId`. When it missed more than the backlog still holds (or the server was
   * restarted since), everything is reported as changed once, under the newest id: the screens then ask again.
   */
  since(lastId: number): StreamEvent[] {
    if (lastId >= this.id) return [];
    const oldest = this.log[0]?.id ?? this.id + 1;
    if (lastId + 1 < oldest) return EVERY_TOPIC.map((topic) => ({ id: this.id, message: { topic } }));
    return this.log.filter((e) => e.id > lastId);
  }
}

/** The id a reader says it saw last: the standard header a browser sends when it reconnects, or `?lastEventId=`. */
function lastSeen(c: Context): number | undefined {
  const raw = c.req.header('last-event-id') ?? c.req.query('lastEventId');
  return raw !== undefined && /^\d{1,16}$/.test(raw) ? Number(raw) : undefined;
}

/** GET /api/stream. */
export function streamHandler(hub: Hub) {
  return (c: Context) => {
    const resumeFrom = lastSeen(c);
    return streamSSE(c, async (stream) => {
      let pending = 0;
      let chain: Promise<unknown> = stream.write(': open\n\n');
      const send = (e: StreamEvent) => {
        if (++pending > MAX_PENDING) { stream.abort(); return; }
        chain = chain.then(async () => {
          pending--;
          if (!stream.aborted) await stream.writeSSE({ id: String(e.id), data: JSON.stringify(e.message) });
        });
      };
      // Listening and reading the backlog happen in the same moment, so no message falls between them or twice.
      // A reader that did not say where it stopped hears only what happens from now on.
      const unsubscribe = hub.subscribe(send);
      stream.onAbort(unsubscribe);
      if (resumeFrom !== undefined) for (const e of hub.since(resumeFrom)) send(e);
      let wake: () => void = () => {};
      stream.onAbort(() => wake());
      while (!stream.aborted) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, hub.keepaliveMs);
          timer.unref();
          wake = () => { clearTimeout(timer); done(); };
        });
        if (!stream.aborted) chain = chain.then(() => stream.write(': keepalive\n\n'));
      }
    });
  };
}
