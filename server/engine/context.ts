import type { DatabaseSync } from 'node:sqlite';
import type { StreamMessage } from '../../shared/api.ts';
import { LEASE_SECONDS } from '../../shared/runner-api.ts';

/** What every engine function needs: the data, a way to tell the open screens, and the clock. */
export interface EngineContext {
  db: DatabaseSync;
  /** Called after a change is committed, never before. */
  publish: (message: StreamMessage) => void;
  now: () => number;
  /** How long a lease lasts without a heartbeat. */
  leaseMs: number;
  /** Where job logs are kept (`<dataDir>/logs/<job>/`). */
  dataDir: string;
}

export function engineContext(o: Pick<EngineContext, 'db' | 'dataDir'> & Partial<EngineContext>): EngineContext {
  return { publish: () => {}, now: Date.now, leaseMs: LEASE_SECONDS * 1000, ...o };
}

/** Collects the messages of one transaction, so they are published once it has committed (and not at all if it rolled back). */
export class Outbox {
  private seen = new Map<string, StreamMessage>();
  add(topic: StreamMessage['topic'], project?: string) { this.seen.set(`${topic}/${project ?? ''}`, { topic, ...(project ? { project } : {}) }); }
  flush(publish: (m: StreamMessage) => void) { for (const m of this.seen.values()) publish(m); this.seen.clear(); }
}
