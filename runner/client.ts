// The runner's way to the server: HTTPS and JSON, always runner to server. When the server cannot be reached, turns the
// runner away for a while or fails on a report, what a job reports (events, log, finish) is kept in `spool/<job>.jsonl`
// and sent again, in order, before anything newer from that job.
// The token is only ever sent as a header; it is never written to the spool or to a log.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_LOG_CHUNK } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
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
  /** The clock, in milliseconds, that says how long a report has been failing. */
  now?: () => number;
}

type Spooled =
  | { op: 'events'; job: string; events: RunnerEvent[] }
  | { op: 'log'; job: string; offset: number; text: string }
  | { op: 'finish'; job: string; body: FinishRequest };

const RETRYABLE = new Set([502, 503, 504]);
/** How long the server may go on failing on one report before it is dropped. */
const GIVE_UP_MS = 24 * 60 * 60 * 1000;
/** How long the server may go on failing on a job's waiting reports before the runner stops holding on to that job. */
const HOLD_JOB_MS = 60 * 60 * 1000;

/**
 * What an error from sending a report means for it. 'server': no report would be taken now (away, token refused, too many
 * calls). 'report': the server failed on this one, and may still take others. 'refused': it will never be taken.
 * Null when the error is not about the server's answer at all.
 */
function troubleOf(e: unknown): 'server' | 'report' | 'refused' | null {
  if (e instanceof Unreachable) return 'server';
  if (!(e instanceof ApiError)) return null;
  if (e.status === 401 || e.status === 403 || e.status === 429) return 'server';
  return e.status === 408 || e.status >= 500 ? 'report' : 'refused';
}
const fingerprint = (line: string) => createHash('sha256').update(line).digest('hex');

/** What the log says where earlier text of it was lost. */
const LOST_NOTE = `${words('log_part_refused').plain}\n`;

/** The bytes the server holds, when it refused log text sent at `offset` because it would start past the end of its log. */
function gapSize(e: unknown, offset: number): number | null {
  if (!(e instanceof ApiError) || e.status !== 409 || e.extra.code !== 'runner_log_gap') return null;
  const size = e.extra.size;
  return typeof size === 'number' && Number.isInteger(size) && size >= 0 && size < offset ? size : null;
}

/** How a flush ended: all sent, held up only by reports the server failed on, or stopped because it takes nothing now. */
type Flushed = 'sent' | 'held' | 'stopped';

export class RunnerClient {
  private base: string;
  private token?: string;
  private spoolDir: string;
  private doFetch: typeof fetch;
  private timeoutMs: number;
  private now: () => number;
  private flushing: Promise<Flushed> | null = null;
  /** When the server first failed on each report that it has not taken since, by the report's fingerprint. */
  private failingSince = new Map<string, number>();
  /**
   * The jobs whose log lost text: where the note about it goes on the server, and how far the server's offsets are from
   * the runner's own for what follows. Set before sending, so a try whose reply is lost goes to the same place again.
   */
  private lostText = new Map<string, { noteAt: number; shift: number }>();

  constructor(o: ClientOptions) {
    this.base = o.baseUrl.replace(/\/+$/, '');
    this.token = o.token;
    this.spoolDir = o.spoolDir;
    this.doFetch = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.now = o.now ?? Date.now;
  }

  private async request<T>(method: string, path: string, body?: unknown, raw?: string): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (raw === undefined && body !== undefined) headers['content-type'] = 'application/json';
    if (raw !== undefined) headers['content-type'] = 'text/plain; charset=utf-8';
    let res: Response;
    let text: string;
    try {
      res = await this.doFetch(`${this.base}${path}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(this.timeoutMs) });
      text = await res.text(); // the connection can still drop, or time out, while the reply is read
    } catch (e) { throw new Unreachable(`The server at ${this.base} did not answer: ${(e as Error).message}`); }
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
      case 'log': return this.sendLog(j, item);
      case 'finish': return this.request<FinishResponse>('POST', `/api/runner/jobs/${j}/finish`, item.body);
    }
  }

  /**
   * Sends one log piece. When the server holds less than the piece's offset, earlier text was dropped: a note goes where
   * the server's log ends, once for each job, and the piece right after it. The piece is sent again at most once.
   */
  private async sendLog(j: string, item: Extract<Spooled, { op: 'log' }>): Promise<LogResponse> {
    const put = (at: number, text: string) => this.request<LogResponse>('PUT', `/api/runner/jobs/${j}/log?offset=${at}`, undefined, text);
    const lost = this.lostText.get(item.job);
    const at = item.offset + (lost?.shift ?? 0);
    try { return await put(at, item.text); } catch (e) {
      const size = gapSize(e, at);
      if (size === null) throw e;
      const noteBytes = Buffer.byteLength(LOST_NOTE);
      // A log that reaches past the note's end already holds it.
      if (lost && size >= lost.noteAt + noteBytes) {
        lost.shift = size - item.offset;
        return put(size, item.text);
      }
      this.lostText.set(item.job, { noteAt: size, shift: size + noteBytes - item.offset });
      await put(size, LOST_NOTE);
      return put(size + noteBytes, item.text);
    }
  }

  /**
   * Sends one report, or keeps it in the spool when the server cannot take it now. Anything already waiting goes first,
   * so the server hears each job in order. The report waits behind the spool when the server takes nothing now, or when
   * reports of its own job are still there; another job's failing report does not hold it up. Throws only when the
   * server refuses the report for good.
   */
  private async report(item: Spooled): Promise<void> {
    if (this.spoolFiles().length) {
      const flushed = await this.flushOnce();
      if (flushed === 'stopped' || existsSync(this.file(item.job))) { this.keep(item); return; }
    }
    try { await this.send(item); } catch (e) {
      const trouble = troubleOf(e);
      if (trouble !== 'server' && trouble !== 'report') throw e;
      if (trouble === 'report') this.failedTooLong(JSON.stringify(item)); // starts this report's 24 hours
      this.keep(item);
    }
  }

  /** Notes when the server first failed on this report, and says whether that is now 24 hours or more ago. */
  private failedTooLong(line: string): boolean {
    const key = fingerprint(line);
    const since = this.failingSince.get(key) ?? this.now();
    this.failingSince.set(key, since);
    return this.now() - since >= GIVE_UP_MS;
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
   * The jobs whose result (the finish report) still waits to be sent. The runner keeps naming them to the server, so the
   * server does not hand the work out again. A job is left out once the server has failed on one of its waiting reports for
   * an hour: a report it can never take must not hold the task for the 24 hours until it is dropped.
   */
  unfinished(): string[] {
    const waiting = new Set<string>(), tooLong = new Set<string>();
    for (const file of this.spoolFiles()) {
      for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
        let item: Spooled | null;
        try { item = JSON.parse(line) as Spooled | null; } catch { continue; }
        if (typeof item?.job !== 'string') continue;
        // The id comes from the line: the file name is cleaned, so it may not be the id.
        if (item.op === 'finish') waiting.add(item.job);
        const since = this.failingSince.get(fingerprint(line));
        if (since !== undefined && this.now() - since >= HOLD_JOB_MS) tooLong.add(item.job);
      }
    }
    return [...waiting].filter((job) => !tooLong.has(job));
  }

  /**
   * Sends what the spool holds, one job's file after another, each in its own order. Stops at the first report when the
   * server takes nothing now (away, token refused, too many calls) and keeps it and everything after it. When the server
   * fails on one report (408, 500 and the like), that report and the rest of its job are kept and the other jobs are
   * still sent; after 24 hours of that the report is dropped. A report the server refuses for good (the job is gone, the
   * text is wrong) cannot ever be sent, so it is dropped. Each drop prints one line, without the report's contents. A log
   * piece that would start past the end of the server's log is not dropped: a note takes the lost text's place and the
   * piece follows it (see `sendLog`). Returns true when everything it found was sent or dropped.
   */
  flush(): Promise<boolean> {
    return this.flushOnce().then((flushed) => flushed === 'sent');
  }
  /** One flush at a time: a caller that arrives during one gets its result. */
  private flushOnce(): Promise<Flushed> {
    this.flushing ??= this.doFlush().finally(() => { this.flushing = null; });
    return this.flushing;
  }
  private async doFlush(): Promise<Flushed> {
    let flushed: Flushed = 'sent';
    for (const file of this.spoolFiles()) {
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      let sent = 0;
      for (const line of lines) {
        let item: Spooled;
        try { item = JSON.parse(line) as Spooled; } catch { sent++; continue; }
        try { await this.send(item); } catch (e) {
          const trouble = troubleOf(e);
          if (trouble === null) throw e;
          if (trouble === 'server') { this.rewrite(file, lines.slice(sent)); return 'stopped'; }
          if (trouble === 'report') {
            if (!this.failedTooLong(line)) { flushed = 'held'; break; }
            console.error(`Dropped the ${item.op} report of job ${item.job}: the server has failed on it for 24 hours.`);
          }
          if (trouble === 'refused') console.error(`Dropped the ${item.op} report of job ${item.job}: the server refused it (${(e as ApiError).status}).`);
        }
        this.failingSince.delete(fingerprint(line));
        sent++;
      }
      this.rewrite(file, lines.slice(sent));
    }
    return flushed;
  }
  private rewrite(file: string, lines: string[]) {
    if (!lines.length) { rmSync(file, { force: true }); return; }
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${lines.join('\n')}\n`);
    renameSync(tmp, file);
  }
}
