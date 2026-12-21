// The runner's way to the server: HTTPS and JSON, always runner to server. When the server cannot be reached, what a
// job reports (events, log, finish) is kept in `spool/<job>.jsonl` and sent again, in order, before anything newer.
// The token is only ever sent as a header; it is never written to the spool or to a log.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_LOG_CHUNK } from '../shared/runner-api.ts';
import type {
  ClaimRequest, ClaimResponse, EventsResponse, FinishRequest, FinishResponse, HeartbeatResponse, HelloRequest, HelloResponse, JoinRequest, JoinResponse, LogResponse, RunnerEvent,
} from '../shared/runner-api.ts';

/** The server did not answer (offline, asleep, restarting). Nothing is wrong with the request. */
export class Unreachable extends Error {}
/** The server answered and refused. `message` is its plain-words reason. */
export class ApiError extends Error {
  status: number;
  extra: Record<string, unknown>;
  /** Set by `log`: how many bytes of the text were taken before this refusal. */
  taken?: number;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) { super(message); this.status = status; this.extra = extra; }
}

export interface ClientOptions {
  baseUrl: string;
  token?: string;
  spoolDir: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Spooled =
  | { op: 'events'; job: string; events: RunnerEvent[] }
  | { op: 'log'; job: string; offset: number; text: string }
  | { op: 'finish'; job: string; body: FinishRequest };

const RETRYABLE = new Set([502, 503, 504]);

export class RunnerClient {
  private base: string;
  private token?: string;
  private spoolDir: string;
  private doFetch: typeof fetch;
  private timeoutMs: number;
  private flushing: Promise<boolean> | null = null;

  constructor(o: ClientOptions) {
    this.base = o.baseUrl.replace(/\/+$/, '');
    this.token = o.token;
    this.spoolDir = o.spoolDir;
    this.doFetch = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 30_000;
  }

  private async request<T>(method: string, path: string, body?: unknown, raw?: string): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (raw === undefined && body !== undefined) headers['content-type'] = 'application/json';
    if (raw !== undefined) headers['content-type'] = 'text/plain; charset=utf-8';
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) { throw new Unreachable(`The server at ${this.base} did not answer: ${(e as Error).message}`); }
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (RETRYABLE.has(res.status)) throw new Unreachable(`The server at ${this.base} is not ready (${res.status}).`);
    if (!res.ok) {
      const j = (json ?? {}) as Record<string, unknown>;
      throw new ApiError(res.status, typeof j.error === 'string' ? j.error : `The server refused the request (${res.status}).`, j);
    }
    return json as T;
  }

  /** Trades the one-time join code for this machine's token. The only call that needs no token. */
  static async join(baseUrl: string, req: JoinRequest, doFetch?: typeof fetch): Promise<JoinResponse> {
    return new RunnerClient({ baseUrl, spoolDir: '', fetch: doFetch }).request<JoinResponse>('POST', '/api/runner/join', req);
  }

  hello(req: HelloRequest) { return this.request<HelloResponse>('POST', '/api/runner/hello', req); }
  heartbeat(running: string[]) { return this.request<HeartbeatResponse>('POST', '/api/runner/heartbeat', { running }); }
  claim(req: ClaimRequest) { return this.request<ClaimResponse>('POST', '/api/runner/claim', req); }

  // ---------- what a job reports: sent now, or kept when the server is away ----------

  events(job: string, events: RunnerEvent[]): Promise<void> {
    return events.length ? this.report({ op: 'events', job, events }) : Promise.resolve();
  }
  /**
   * Sends log text in pieces of at most MAX_LOG_CHUNK bytes, in order, and returns how many bytes were taken: sent, or kept in the spool.
   * A piece the server refuses for good stops the rest and is thrown, with the bytes taken before it in `taken` on the error.
   */
  async log(job: string, offset: number, text: string): Promise<number> {
    if (!text) return 0;
    const bytes = Buffer.from(text, 'utf8');
    let start = 0;
    while (start < bytes.length) {
      let end = Math.min(start + MAX_LOG_CHUNK, bytes.length);
      // Never cut inside a multi-byte character: back up to where it starts (continuation bytes are 10xxxxxx).
      while (end < bytes.length && end > start + 1 && (bytes[end]! & 0xc0) === 0x80) end--;
      try {
        await this.report({ op: 'log', job, offset: offset + start, text: bytes.toString('utf8', start, end) });
      } catch (e) {
        if (e instanceof Error) (e as ApiError).taken = start;
        throw e;
      }
      start = end;
    }
    return bytes.length;
  }
  finish(job: string, body: FinishRequest): Promise<void> {
    return this.report({ op: 'finish', job, body });
  }

  private send(item: Spooled): Promise<unknown> {
    const j = encodeURIComponent(item.job);
    switch (item.op) {
      case 'events': return this.request<EventsResponse>('POST', `/api/runner/jobs/${j}/events`, { events: item.events });
      case 'log': return this.request<LogResponse>('PUT', `/api/runner/jobs/${j}/log?offset=${item.offset}`, undefined, item.text);
      case 'finish': return this.request<FinishResponse>('POST', `/api/runner/jobs/${j}/finish`, item.body);
    }
  }

  /** Sends one report. Anything already waiting in the spool goes first, so the server hears everything in order. */
  private async report(item: Spooled): Promise<void> {
    if (this.spoolFiles().length && !(await this.flush())) { this.keep(item); return; }
    try { await this.send(item); } catch (e) {
      if (e instanceof Unreachable) { this.keep(item); return; }
      throw e;
    }
  }

  private file(job: string) { return join(this.spoolDir, `${job.replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`); }
  private keep(item: Spooled) {
    mkdirSync(this.spoolDir, { recursive: true });
    appendFileSync(this.file(item.job), `${JSON.stringify(item)}\n`);
  }
  private spoolFiles(): string[] {
    if (!existsSync(this.spoolDir)) return [];
    return readdirSync(this.spoolDir).filter((f) => f.endsWith('.jsonl')).map((f) => join(this.spoolDir, f))
      .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs || a.localeCompare(b));
  }
  /** How many reports are waiting to be sent. */
  pending(): number {
    return this.spoolFiles().reduce((n, f) => n + readFileSync(f, 'utf8').split('\n').filter(Boolean).length, 0);
  }

  /**
   * Sends what the spool holds, oldest first. Stops at the first report the server cannot take now (still away, or
   * the token was refused) and keeps it and everything after it. A report the server refuses for good (the job is
   * gone, the text is wrong) cannot ever be sent, so it is dropped. Returns true when the spool is empty.
   */
  flush(): Promise<boolean> {
    this.flushing ??= this.doFlush().finally(() => { this.flushing = null; });
    return this.flushing;
  }
  private async doFlush(): Promise<boolean> {
    for (const file of this.spoolFiles()) {
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      let sent = 0;
      for (const line of lines) {
        let item: Spooled;
        try { item = JSON.parse(line) as Spooled; } catch { sent++; continue; }
        try { await this.send(item); } catch (e) {
          if (e instanceof Unreachable) { this.rewrite(file, lines.slice(sent)); return false; }
          if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 429)) { this.rewrite(file, lines.slice(sent)); return false; }
          if (!(e instanceof ApiError)) throw e;
        }
        sent++;
      }
      rmSync(file, { force: true });
    }
    return true;
  }
  private rewrite(file: string, lines: string[]) {
    if (!lines.length) { rmSync(file, { force: true }); return; }
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${lines.join('\n')}\n`);
    renameSync(tmp, file);
  }
}
