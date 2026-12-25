// The runner's way to the server: HTTPS and JSON, always runner to server. When the server cannot be reached (or something
// else answers in its place), turns the runner away for a while or fails on a report, what a job reports (events, log,
// finish) is kept in `spool/<job>.jsonl` and sent again, in order, before anything newer from that job. How long the server
// has failed on each report, and how far a job's log was shifted, are kept in `spool/state.json`, so that a restart of the
// runner does not forget them. A kept file that cannot be written again (no space left) stays as it was, and never stops a
// live report. A kept file that cannot be read is skipped and left as it is, and fails for itself only: the other reports
// are sent, and the runner can still say hello. New log text of its job waits behind such a file, so that the log stays
// whole. Log text that must wait and cannot be added to its job's file (a full disk, say) is held in memory, up to the size
// a job's log may have.
// A job's events are sent in batches the server takes.
// The token is only ever sent as a header; it is never written to the spool or to a log.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_EVENTS, MAX_LOG_BYTES, MAX_LOG_CHUNK } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { printError } from './console.ts';
import type {
  ClaimRequest, ClaimResponse, EventsResponse, FinishRequest, FinishResponse, HeartbeatResponse, HelloRequest, HelloResponse, JoinRequest, JoinResponse, KeptAttempt, LogResponse, RunnerEvent, WorktreesResponse,
} from '../shared/runner-api.ts';

/** The server did not answer (offline, asleep, restarting). Nothing is wrong with the request. */
export class Unreachable extends Error {}
/**
 * Something answered as if all went well, but not VibMngr: a network's sign-in page, a proxy's page, another web service,
 * also one that answers with JSON of its own.
 * The server heard nothing, so it counts as away. The message never holds what that answer said.
 */
export class NotAnAnswer extends Unreachable {}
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
type LogPiece = Extract<Spooled, { op: 'log' }>;

const RETRYABLE = new Set([502, 503, 504]);
/** How long the server may go on failing on one report before it is dropped. */
const GIVE_UP_MS = 24 * 60 * 60 * 1000;
/** How long the server may go on failing on a job's waiting reports before the runner stops holding on to that job. */
const HOLD_JOB_MS = 60 * 60 * 1000;

/**
 * What an error from sending a report means for it. 'server': no report would be taken now (away, token refused, too many
 * calls). 'report': this one was not taken and may be later, while others may still be taken: the server failed on it, or
 * something else (a proxy, another web service) refused it. 'refused': it will never be taken: VibMngr refused it, or it
 * is too large, whoever says so. VibMngr's own refusals have a text in `error`, also those of an older server.
 * Null when the error is not about the server's answer at all.
 */
function troubleOf(e: unknown): 'server' | 'report' | 'refused' | null {
  if (e instanceof Unreachable) return 'server';
  if (!(e instanceof ApiError)) return null;
  if (e.status === 401 || e.status === 403 || e.status === 429) return 'server';
  if (e.status === 408 || e.status >= 500) return 'report';
  if (e.status === 413) return 'refused'; // the same report would be too large again
  return isObject(e.extra) && typeof e.extra.error === 'string' ? 'refused' : 'report';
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

/**
 * How a flush ended: all sent; held up only by reports the server failed on or by files that cannot be read; or stopped
 * because the server takes nothing now.
 */
type Flushed = 'sent' | 'held' | 'stopped';

/** Where the note about lost log text stands on the server, and how far the server's offsets are from the runner's own. */
type Lost = { noteAt: number; shift: number };
/**
 * What `state.json` holds: fingerprints and numbers by job. Never the text of a report, the token or an address. `held` is
 * where the log text held in memory ends, for each job that has some.
 */
interface KeptState { failing: Record<string, number>; lost: Record<string, Lost>; held?: Record<string, number> }
const endOf = (piece: LogPiece) => piece.offset + Buffer.byteLength(piece.text);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function isKeptState(v: unknown): v is KeptState {
  if (!isObject(v) || !isObject(v.failing) || !isObject(v.lost)) return false;
  if (v.held !== undefined && !(isObject(v.held) && Object.values(v.held).every((end) => Number.isInteger(end)))) return false;
  return Object.values(v.failing).every((since) => Number.isFinite(since))
    && Object.values(v.lost).every((l) => isObject(l) && Number.isInteger(l.noteAt) && Number.isInteger(l.shift));
}
/**
 * Whether an object is VibMngr's answer to a call: it has the field that call's route always sends. No other field is
 * looked at, so an older or a newer server keeps working.
 */
type Expected = (answer: Record<string, unknown>) => boolean;
const reportTaken: Expected = (a) => a.ok === true;
const hasList = (field: string): Expected => (a) => Array.isArray(a[field]);
const jobOrNone: Expected = (a) => a.job === null || (isObject(a.job) && typeof a.job.id === 'string' && isObject(a.job.payload));
const hasToken: Expected = (a) => typeof a.token === 'string' && a.token !== '';
const linesOf = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean);

/**
 * The events in order, in lists of at most MAX_EVENTS whose request body is at most MAX_LOG_CHUNK bytes. An event that is
 * larger than that by itself is a list of its own.
 */
function batchesOf(events: RunnerEvent[]): RunnerEvent[][] {
  const empty = Buffer.byteLength(JSON.stringify({ events: [] }));
  const batches: RunnerEvent[][] = [];
  let batch: RunnerEvent[] = [];
  let size = empty;
  for (const event of events) {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    // The 1 is the comma before an event that is not the first of its list.
    if (batch.length && (batch.length === MAX_EVENTS || size + 1 + bytes > MAX_LOG_CHUNK)) {
      batches.push(batch);
      batch = [];
      size = empty;
    }
    size += (batch.length ? 1 : 0) + bytes;
    batch.push(event);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** The report a kept line holds, or null when it cannot be used: cut short, not JSON, or not a report with all its op needs. */
function readLine(line: string): Spooled | null {
  let v: unknown;
  try { v = JSON.parse(line); } catch { return null; }
  if (!isObject(v) || typeof v.job !== 'string' || !v.job) return null;
  const whole = v.op === 'events' ? Array.isArray(v.events)
    : v.op === 'log' ? Number.isInteger(v.offset) && (v.offset as number) >= 0 && typeof v.text === 'string'
    : v.op === 'finish' && isObject(v.body);
  return whole ? (v as Spooled) : null;
}

/** Whether the file holds something and does not end a line: a write to it was cut short. Reads the last byte only. */
function endsMidLine(file: string): boolean {
  if (!existsSync(file)) return false;
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    if (!size) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last.toString() !== '\n';
  } finally { closeSync(fd); }
}

export class RunnerClient {
  private base: string;
  private token?: string;
  private spoolDir: string;
  private doFetch: typeof fetch;
  private timeoutMs: number;
  private now: () => number;
  private flushing: Promise<Flushed> | null = null;
  /**
   * When the server first failed on each report (or something else first refused it) that it has not taken since, by the report's fingerprint. Kept in
   * `state.json` too: a restart does not start a report's hour, or its 24 hours, again.
   */
  private failingSince = new Map<string, number>();
  /**
   * The jobs whose log lost text: where the note about it goes on the server, and how far the server's offsets are from
   * the runner's own for what follows. Set, and written to `state.json`, before sending, so a try whose reply is lost goes
   * to the same place again, also after a restart. Forgotten once the job's finish report was taken or dropped.
   */
  private lostText = new Map<string, Lost>();
  private stateRead = false;
  /**
   * The kept files that could not be written again (no space left, a folder that cannot be written), with how many lines
   * from their start were already sent or dropped. Those are skipped until a rewrite works. Only `keep()` adds lines,
   * always at the end, so the count stays right. It is held in memory only: after a restart those lines are sent once
   * more, which the server already ignores (a finish answers `ignored`, events have ids, and a log piece has its offset).
   */
  private dealt = new Map<string, number>();
  /** Jobs that have ended while some of their log may still wait to be sent: their shift waits until that is gone. */
  private ended = new Set<string>();
  /**
   * Log pieces that had to wait and could not be added to their job's kept file, by job, oldest first. They go into the
   * file as soon as it takes them, or are sent after the lines it holds. The text is in memory only. `state.json`
   * keeps where it ends, so that after a restart an empty piece there makes the server's log say that text was lost.
   */
  private heldLogs = new Map<string, LogPiece[]>();
  /** The kept files that could not be read when last tried, so that each is said once and not on every flush. */
  private unreadable = new Set<string>();

  constructor(o: ClientOptions) {
    this.base = o.baseUrl.replace(/\/+$/, '');
    this.token = o.token;
    this.spoolDir = o.spoolDir;
    this.doFetch = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.now = o.now ?? Date.now;
  }

  private async request<T>(method: string, path: string, expected: Expected, body?: unknown, raw?: string): Promise<T> {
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
    // Every runner route answers with an object that holds what was asked for. Anything else must not count as a report
    // that was taken, or be read as the server's word.
    if (!isObject(json) || !expected(json)) {
      const address = this.base.replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/i, '$1'); // without a sign-in in it
      throw new NotAnAnswer(`Something other than VibMngr answered at ${address}.`);
    }
    return json as T;
  }

  /** Trades the one-time join code for this machine's token. The only call that needs no token. */
  static async join(baseUrl: string, req: JoinRequest, doFetch?: typeof fetch): Promise<JoinResponse> {
    return new RunnerClient({ baseUrl, spoolDir: '', fetch: doFetch }).request<JoinResponse>('POST', '/api/runner/join', hasToken, req);
  }

  hello(req: HelloRequest) { return this.request<HelloResponse>('POST', '/api/runner/hello', hasList('discard'), req); }
  heartbeat(running: string[]) { return this.request<HeartbeatResponse>('POST', '/api/runner/heartbeat', hasList('commands'), { running }); }
  worktrees(kept: KeptAttempt[], stuck?: KeptAttempt[]) { return this.request<WorktreesResponse>('POST', '/api/runner/worktrees', hasList('discard'), { kept, stuck }); }
  claim(req: ClaimRequest) { return this.request<ClaimResponse>('POST', '/api/runner/claim', jobOrNone, req); }

  // ---------- what a job reports: sent now, or kept when the server is away ----------

  /**
   * Sends a job's events in batches the server takes (see `batchesOf`), in order; each is sent, or kept in the spool. A
   * batch the server refuses for good does not stop the ones after it: all are tried, then the first refusal is thrown.
   */
  async events(job: string, events: RunnerEvent[]): Promise<void> {
    let refused: unknown;
    for (const batch of batchesOf(events)) {
      try { await this.report({ op: 'events', job, events: batch }); } catch (e) {
        if (troubleOf(e) !== 'refused') throw e;
        refused ??= e;
      }
    }
    if (refused) throw refused;
  }
  /**
   * Sends log text in pieces of at most MAX_LOG_CHUNK bytes, in order, and returns how many bytes were taken: sent, kept in
   * the spool, or held in memory when it must wait and cannot be added to the job's file.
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
      case 'events': return this.request<EventsResponse>('POST', `/api/runner/jobs/${j}/events`, reportTaken, { events: item.events });
      case 'log': return this.sendLog(j, item);
      case 'finish': return this.request<FinishResponse>('POST', `/api/runner/jobs/${j}/finish`, reportTaken, item.body);
    }
  }

  /**
   * Sends one log piece. When the server holds less than the piece's offset, earlier text was dropped: a note goes where
   * the server's log ends, once for each job, and the piece right after it. The piece is sent again at most once.
   */
  private async sendLog(j: string, item: LogPiece): Promise<LogResponse> {
    const put = (at: number, text: string) => this.request<LogResponse>('PUT', `/api/runner/jobs/${j}/log?offset=${at}`, reportTaken, undefined, text);
    this.readState();
    const lost = this.lostText.get(item.job);
    const at = item.offset + (lost?.shift ?? 0);
    try { return await put(at, item.text); } catch (e) {
      const size = gapSize(e, at);
      if (size === null) throw e;
      const noteBytes = Buffer.byteLength(LOST_NOTE);
      // A log that reaches past the note's end already holds it.
      if (lost && size >= lost.noteAt + noteBytes) {
        this.shiftLog(item.job, { noteAt: lost.noteAt, shift: size - item.offset });
        return put(size, item.text);
      }
      this.shiftLog(item.job, { noteAt: size, shift: size + noteBytes - item.offset });
      await put(size, LOST_NOTE);
      return put(size + noteBytes, item.text);
    }
  }

  /**
   * Sends one report, or keeps it in the spool when the server cannot take it now. Anything already waiting goes first,
   * so the server hears each job in order. The report waits behind the spool when the server takes nothing now, or when
   * reports of its own job still wait there; another job's failing report does not hold it up. When the job's own kept file
   * cannot be read, events and the finish are sent live, but a log piece waits behind that file: sent before the earlier
   * text in it, it would make the server take that text for lost. A log piece that must wait and cannot be added to the
   * file is held in memory (see `keepOrHold`). A refusal that is not VibMngr's own keeps the report too (see `troubleOf`).
   * Throws only when the report is refused for good, or when events or the finish can be neither sent nor kept.
   */
  private async report(item: Spooled): Promise<void> {
    this.readState();
    if (this.spoolFiles().length || this.heldLogs.size) {
      const flushed = await this.flushOnce();
      const waiting = this.waitingIn(this.file(item.job));
      if (item.op === 'log' && (!waiting || this.heldLogs.has(item.job))) { this.keepOrHold(item); return; }
      if (flushed === 'stopped' || waiting?.length) { this.queue(item); return; }
    }
    try { await this.send(item); } catch (e) {
      const trouble = troubleOf(e);
      if (trouble === 'server' || trouble === 'report') {
        this.queue(item);
        if (trouble === 'report') this.failedTooLong(JSON.stringify(item)); // starts this report's 24 hours
        return;
      }
      if (trouble === 'refused' && item.op === 'finish') this.release([item.job]);
      throw e;
    }
    if (item.op === 'finish') this.release([item.job]);
  }

  /** Notes when the server first failed on this report, and says whether that is now 24 hours or more ago. */
  private failedTooLong(line: string): boolean {
    this.readState();
    const key = fingerprint(line);
    let since = this.failingSince.get(key);
    if (since === undefined) {
      since = this.now();
      this.failingSince.set(key, since);
      this.writeState();
    }
    return this.now() - since >= GIVE_UP_MS;
  }

  private shiftLog(job: string, lost: Lost) {
    const old = this.lostText.get(job);
    if (old?.noteAt === lost.noteAt && old.shift === lost.shift) return;
    this.lostText.set(job, lost);
    this.writeState();
  }
  /**
   * Forgets the shift of each of these finished jobs. It stays, and the job waits in `ended`, while log text of the job is
   * held in memory, or its file holds lines a restart would send again, or cannot be read, so it may hold lines to send.
   */
  private release(jobs: Iterable<string>) {
    const over: string[] = [];
    for (const job of jobs) {
      const file = this.file(job);
      if (this.heldLogs.has(job) || this.dealt.has(file) || this.unreadable.has(file)) this.ended.add(job);
      else { this.ended.delete(job); over.push(job); }
    }
    this.forgetShifts(over);
  }
  /** Nothing more of these jobs' logs will be sent. */
  private forgetShifts(jobs: string[]) {
    this.readState();
    if (jobs.filter((job) => this.lostText.delete(job)).length) this.writeState();
  }

  private stateFile() { return join(this.spoolDir, 'state.json'); }
  /**
   * Reads `state.json`, once, before the first use of what it holds. A client without a spool folder (joining) has none.
   * A time whose report no longer waits is left out, and a time in the future counts as now. While a kept file cannot be
   * read, every time stays: its report may be in that file. A `state.json` that cannot be used counts as empty.
   */
  private readState() {
    if (this.stateRead || !this.spoolDir) return;
    this.stateRead = true;
    let kept: unknown;
    try { kept = JSON.parse(readFileSync(this.stateFile(), 'utf8')); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    }
    // The line never says what the file holds: an error from JSON.parse quotes it.
    if (!isKeptState(kept)) { printError(`Could not use ${this.stateFile()}, so it counts as empty.`); return; }
    for (const [job, { noteAt, shift }] of Object.entries(kept.lost)) this.lostText.set(job, { noteAt, shift });
    // The text held before a restart is gone. An empty piece where it ended waits in its place, and ends the job's log.
    for (const [job, end] of Object.entries(kept.held ?? {})) {
      this.heldLogs.set(job, [{ op: 'log', job, offset: end, text: '' }]);
      this.ended.add(job);
    }
    const files = this.spoolFiles().map((file) => this.linesIn(file));
    const allRead = files.every((lines) => lines !== null);
    const waiting = new Set(files.flatMap((lines) => (lines ?? []).map(fingerprint)));
    const now = this.now();
    let changed = false;
    for (const [key, since] of Object.entries(kept.failing)) {
      const stays = !allRead || waiting.has(key);
      if (stays) this.failingSince.set(key, Math.min(since, now));
      if (!stays || since > now) changed = true;
    }
    if (changed) this.writeState();
  }
  /** Writes `state.json` as it is now, or removes it when there is nothing to keep. A failure never stops a report. */
  private writeState() {
    if (!this.spoolDir) return;
    const file = this.stateFile();
    try {
      if (!this.failingSince.size && !this.lostText.size && !this.heldLogs.size) { rmSync(file, { force: true }); return; }
      mkdirSync(this.spoolDir, { recursive: true });
      const held = Object.fromEntries([...this.heldLogs].map(([job, pieces]) => [job, endOf(pieces.at(-1)!)]));
      const kept: KeptState = { failing: Object.fromEntries(this.failingSince), lost: Object.fromEntries(this.lostText), held };
      writeFileSync(`${file}.tmp`, JSON.stringify(kept), { flush: true }); // on disk before it replaces the old file
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      printError(`Could not write ${file} (${(e as NodeJS.ErrnoException).code ?? 'unknown error'}). A restart may forget how long reports have failed.`);
    }
  }

  private file(job: string) { return join(this.spoolDir, `${job.replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl`); }
  private keep(item: Spooled) {
    mkdirSync(this.spoolDir, { recursive: true });
    const file = this.file(item.job);
    // Never behind a line that was cut short: both would be unreadable. When the end of the file cannot be read, a new
    // line is started all the same: an empty line is passed over.
    let cut = true;
    try { cut = endsMidLine(file); } catch { /* cannot tell */ }
    // On disk before this returns: a power cut just after must not lose a kept report.
    appendFileSync(file, `${cut ? '\n' : ''}${JSON.stringify(item)}\n`, { flush: true });
  }
  /** Makes a report wait. Events and the finish are thrown when they cannot be kept; a log piece is then held. */
  private queue(item: Spooled) {
    if (item.op === 'log') this.keepOrHold(item);
    else this.keep(item);
  }
  /**
   * A log piece that must wait: added to its job's file where it can be, else held in memory. Once one piece of a job is
   * held, the later ones are held too, so that they stay in order.
   */
  private keepOrHold(item: LogPiece) {
    if (!this.heldLogs.has(item.job)) {
      try { this.keep(item); return; } catch (e) {
        // Only the file and the code: never the text.
        printError(`Could not add to ${this.file(item.job)} (${(e as NodeJS.ErrnoException).code ?? 'unknown error'}). The job's log text waits in memory.`);
      }
    }
    this.hold(item);
  }
  /** Holds a log piece in memory. Past the limit the oldest text goes; the server's log then says that text was lost. */
  private hold(item: LogPiece) {
    const pieces = this.heldLogs.get(item.job) ?? [];
    pieces.push(item);
    let size = pieces.reduce((n, piece) => n + Buffer.byteLength(piece.text), 0);
    while (size > MAX_LOG_BYTES) size -= Buffer.byteLength(pieces.shift()!.text);
    this.heldLogs.set(item.job, pieces);
    this.writeState();
  }
  /** Moves the pieces held in memory into their job's kept file, in order, as far as the files take them again. */
  private keepHeld() {
    let moved = false;
    for (const [job, pieces] of this.heldLogs) {
      while (pieces.length) {
        try { this.keep(pieces[0]!); } catch { break; } // said when the first one was held
        pieces.shift();
        moved = true;
      }
      if (!pieces.length) this.heldLogs.delete(job);
    }
    if (moved) this.writeState();
  }
  /** The kept files, oldest first. One whose age cannot be read comes first; reading it then says what is wrong. */
  private spoolFiles(): string[] {
    if (!existsSync(this.spoolDir)) return [];
    const changedAt = (file: string) => { try { return statSync(file).mtimeMs; } catch { return 0; } };
    return readdirSync(this.spoolDir).filter((f) => f.endsWith('.jsonl')).map((f) => join(this.spoolDir, f))
      .sort((a, b) => changedAt(a) - changedAt(b) || a.localeCompare(b));
  }
  /**
   * The lines of a kept file, or null when it cannot be read. That is said once, and again only after the file was read in
   * between. A file that is no longer there holds no lines.
   */
  private linesIn(file: string): string[] | null {
    try {
      const lines = linesOf(file);
      this.unreadable.delete(file);
      return lines;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? 'unknown error';
      // A link to something that is missing also says ENOENT, but it is there, and what it points to may come back.
      if (code === 'ENOENT' && !lstatSync(file, { throwIfNoEntry: false })) { this.unreadable.delete(file); return []; }
      if (!this.unreadable.has(file)) {
        this.unreadable.add(file);
        // Only the file and the code: never what the file holds.
        printError(`Could not read ${file} (${code}). It is left as it is for now.`);
      }
      return null;
    }
  }
  /** The lines of a kept file that still wait: without those dealt with that could not be taken out. Null as for `linesIn`. */
  private waitingIn(file: string): string[] | null {
    return this.linesIn(file)?.slice(this.dealt.get(file) ?? 0) ?? null;
  }
  /** How many reports are waiting to be sent: those in the files that can be read, and the log pieces held in memory. */
  pending(): number {
    this.readState();
    const held = [...this.heldLogs.values()].reduce((n, pieces) => n + pieces.length, 0);
    return this.spoolFiles().reduce((n, f) => n + (this.waitingIn(f)?.length ?? 0), held);
  }

  /**
   * The jobs whose result (the finish report) still waits to be sent. The runner keeps naming them to the server, so the
   * server does not hand the work out again. A file that cannot be read names no job. A job is left out once the server has
   * failed on one of its waiting reports for an hour: a report it can never take must not hold the task for the 24 hours
   * until it is dropped.
   */
  unfinished(): string[] {
    this.readState();
    const waiting = new Set<string>(), tooLong = new Set<string>();
    for (const file of this.spoolFiles()) {
      for (const line of this.waitingIn(file) ?? []) {
        const item = readLine(line);
        if (!item) continue;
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
   * fails on one report (408, 500 and the like), or something other than VibMngr refuses it (a page with 404, say), that
   * report and the rest of its job are kept and the other jobs are still sent; after 24 hours of that the report is
   * dropped. A report VibMngr refuses for good (the job is gone, the text is wrong), or one that is too large, cannot ever
   * be sent, so it is dropped. So is a kept line that holds no usable report (see `readLine`), for
   * example one cut short by a full disk. Each drop prints one line, without the report's contents. A log
   * piece that would start past the end of the server's log is not dropped: a note takes the lost text's place and the
   * piece follows it (see `sendLog`). A file that cannot be written again is said, and the others are still sent (see
   * `takeOut`). A file that cannot be read is skipped and does not hold up the others (see `linesIn`). Log pieces held in
   * memory go into their files first where they can, and the rest are sent after what their file holds (see `sendHeld`).
   * Returns true when everything it found was sent or dropped, and no file was skipped.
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
    this.readState();
    this.keepHeld();
    let flushed: Flushed = 'sent';
    for (const file of this.spoolFiles()) {
      const lines = this.waitingIn(file);
      if (!lines) { flushed = 'held'; continue; }
      // How many lines from the file's start are done with: those of an earlier flush that could not take them out too.
      let done = this.dealt.get(file) ?? 0;
      for (const line of lines) {
        const item = readLine(line);
        if (!item) {
          printError(`Dropped an unreadable line from ${file}.`);
          if (this.failingSince.delete(fingerprint(line))) this.writeState();
          done++;
          continue;
        }
        const sent = await this.sendWaiting(item, line);
        if (sent === 'stopped') { this.takeOut(file, done); return 'stopped'; }
        if (sent === 'held') { flushed = 'held'; break; }
        done++;
      }
      this.takeOut(file, done);
    }
    const held = await this.sendHeld();
    return held === 'sent' ? flushed : held;
  }
  /**
   * Sends one waiting report, kept as `line`. 'sent' when it no longer waits: taken, or dropped for good and said. 'held'
   * when this one was not taken but may be later (see `troubleOf`), 'stopped' when the server takes nothing now.
   */
  private async sendWaiting(item: Spooled, line: string): Promise<Flushed> {
    try { await this.send(item); } catch (e) {
      const trouble = troubleOf(e);
      if (trouble === null) throw e;
      if (trouble === 'server') return 'stopped';
      if (trouble === 'report') {
        if (!this.failedTooLong(line)) return 'held';
        printError(`Dropped the ${item.op} report of job ${item.job}: the server has failed on it for 24 hours.`);
      }
      if (trouble === 'refused') printError(`Dropped the ${item.op} report of job ${item.job}: the server refused it (${(e as ApiError).status}).`);
    }
    if (this.failingSince.delete(fingerprint(line))) this.writeState();
    return 'sent';
  }
  /** Sends the pieces still held in memory, of each job whose kept file can be read and holds nothing more to send. */
  private async sendHeld(): Promise<Flushed> {
    let flushed: Flushed = 'sent';
    for (const [job, pieces] of this.heldLogs) {
      const waiting = this.waitingIn(this.file(job));
      if (!waiting || waiting.length) { flushed = 'held'; continue; }
      while (pieces.length) {
        const piece = pieces[0]!;
        const sent = await this.sendWaiting(piece, JSON.stringify(piece));
        if (sent === 'stopped') return 'stopped';
        if (sent === 'held') { flushed = 'held'; break; }
        // Not blindly the first: the memory limit may have taken this piece out while it was being sent.
        if (pieces[0] === piece) pieces.shift();
      }
      if (pieces.length) continue;
      this.heldLogs.delete(job);
      this.writeState();
      if (this.ended.has(job)) this.release([job]);
    }
    return flushed;
  }
  /**
   * Takes the first `done` lines, the ones sent or dropped, out of a kept file and leaves the rest; with nothing left the
   * file is removed. The file is read again, because a report of the job may have been kept while the flush was sending:
   * that line waits for the next flush. Counting from the start is safe: only `keep()` adds lines, always at the end, and
   * only one flush runs at a time. Reading and writing are one synchronous step, so no line can come in between. When the
   * file cannot be read again or written it stays as it was, and `done` is remembered (see `dealt`). The shift of a finished
   * job's log is forgotten only once the file holds nothing more to send (see `release`).
   */
  private takeOut(file: string, done: number) {
    const lines = this.linesIn(file);
    if (!lines) { this.dealt.set(file, done); return; }
    const left = lines.slice(done);
    const tmp = `${file}.tmp`;
    try {
      if (!left.length) rmSync(file, { force: true });
      else {
        writeFileSync(tmp, `${left.join('\n')}\n`, { flush: true }); // on disk before it replaces the old file
        renameSync(tmp, file);
      }
    } catch (e) {
      this.dealt.set(file, done);
      // Only the file and the code: never a line of the file.
      printError(`Could not rewrite ${file} (${(e as NodeJS.ErrnoException).code ?? 'unknown error'}). It stays as it was for now.`);
      // A half-written copy would only take up room. When it cannot be removed, the next rewrite writes over it.
      try { rmSync(tmp, { force: true }); } catch { /* said above */ }
      return;
    }
    this.dealt.delete(file);
    const finished = new Set([...this.ended].filter((job) => this.file(job) === file));
    for (const line of lines.slice(0, done)) {
      const item = readLine(line);
      if (item?.op === 'finish') finished.add(item.job);
    }
    // A log piece that was held can follow its job's finish in the file.
    if (left.length) for (const job of finished) this.ended.add(job);
    else this.release(finished);
  }
}
