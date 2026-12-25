// The runner: one per machine, run by its own unix user. It calls the server (never the other way), says hello,
// heartbeats every 15 s, claims jobs, runs them and reports. `node runner/index.ts --join CODE --server URL` joins once,
// and so does VIBMNGR_JOIN_CODE=CODE in the environment; after that `node runner/index.ts` runs the loop.
// Once the token file exists, a code left in the environment is ignored; an explicit --join still joins again.
// `--check-key` is for the installer: it asks the server once whether it still takes the key in the token file.
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, hostname, platform, totalmem } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AdapterRegistry } from './adapters/index.ts';
import { connectionEnvFor, defaultAdapters, machineSecrets } from './adapters/index.ts';
import { ApiError, NotAnAnswer, RunnerClient, Unreachable } from './client.ts';
import { codeMark } from './code-mark.ts';
import { LOOKUP_REACH, hideForConsole, hideInAddresses, hideOnConsole, lookupMessages, mayBecomeLookup, printError } from './console.ts';
import { RunnerHome, discardAttempt, keptAttempts, pruneAllAttemptRefs, removeLeftoverCheckouts, safeName } from './git.ts';
import { cutOff, removeLeftoverRuns, removeLeftoverTalks, runJob } from './jobs.ts';
import type { JobEnv } from './jobs.ts';
import { hideEvents, hideResult } from './hide-report.ts';
import { hiddenForms, makeLogHider, redact, sleep } from './process.ts';
import type { SandboxOptions } from './sandbox.ts';
import { words } from '../shared/words.ts';
import { RUNNER_WORDS } from '../shared/words-runner.ts';
import { sandboxStatus } from './sandbox.ts';
import { HEARTBEAT_SECONDS, MAX_KEPT_ATTEMPTS, MAX_LOG_CHUNK, MAX_SANDBOX_TECH } from '../shared/runner-api.ts';
import type { BuildPayload, ClaimedJob, FinishRequest, HelloRequest, JobPayload, KeptAttempt, JobResult, MachineSlots, ProviderReport, RunnerEvent, SandboxReport } from '../shared/runner-api.ts';

export const RUNNER_VERSION = '0.1.0';
/**
 * What join and hello send: RUNNER_VERSION, a '+' and the mark of this runner's own folder, so the server can tell older
 * code. Worked out once, now: the files can be replaced while this process still runs the old ones.
 */
const SENT_VERSION = (() => {
  try {
    const mark = codeMark(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
    return mark ? `${RUNNER_VERSION}+${mark}` : RUNNER_VERSION;
  } catch {
    return RUNNER_VERSION; // a file that cannot be read must not stop the runner; the server then shows it as older
  }
})();
// This computer's own provider and proxy keys never show on its console either.
hideOnConsole(machineSecrets);
/** The exit code of --check-key when the server refuses the key. install/runner-install.sh joins again on this one only. */
export const KEY_REFUSED_EXIT = 3;
/** The server takes no longer list of jobs in a heartbeat. */
const MAX_LISTED_JOBS = 200;
/** How long a running runner waits before it removes old kept attempts again. */
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
/** How long the server may leave every request unanswered before the runner says so. A restart is shorter than this. */
const SAY_AWAY_AFTER_MS = 5 * 60 * 1000;
/** The answers client.ts counts as no answer: the server is not ready. */
const NOT_READY = new Set([502, 503, 504]);
/**
 * Whether something else answers at the server's address: a 2xx that is not VibMngr's data, or a 404 that carries neither
 * a word code of VibMngr's nor a text naming it (another web service, or a wrong path).
 */
function somethingElseAnswers(e: unknown): boolean {
  if (e instanceof NotAnAnswer) return true;
  if (!(e instanceof ApiError) || e.status !== 404) return false;
  const { code } = e.extra;
  return !(typeof code === 'string' && Object.hasOwn(RUNNER_WORDS, code)) && !e.message.includes('VibMngr');
}
/** The server's address as it may be printed: without a user name or password in it, however badly it was typed. */
const shownAddress = (server: string) => server.replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/i, '$1').replace(/\/+$/, '');
/**
 * Whether an address holds a sign-in, which fetch refuses to send a request to. An address that cannot be read as http or
 * https (no scheme, or a '/' in the password) is taken to hold one when it has an '@'.
 */
export function hasSignIn(address: string): boolean {
  let url: URL | undefined;
  try { url = new URL(address); } catch { /* judged by its '@' below */ }
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') return address.includes('@');
  return url.username !== '' || url.password !== '';
}
/** What is said of an address where something else answers: what to check. */
const wrongAddressText = (server: string) => words('runner_wrong_address', { address: shownAddress(server) }).plain;

export interface RunnerConfig {
  server: string;
  /** The runner's own folder: repos, worktrees, spool, token. */
  home: string;
  tokenFile: string;
  /** The adapter kind used when a job names none. */
  adapter: string | null;
  engineerSlots: number;
  testSlots: number;
  /** How long to wait before asking for work again when there was none. */
  pollMs: number;
  heartbeatMs: number;
  name: string;
  fetch?: typeof fetch;
  adapters?: AdapterRegistry;
  now?: () => number;
  /** For tests only. A real runner leaves it out and uses the sandbox of its machine. */
  sandbox?: SandboxOptions;
  /**
   * For the sample runner VibMngr starts itself: removing the sample data removes its key, and nobody has to act on that,
   * nor on the other things said here about a refusal or a server that does not answer.
   */
  quietWhenRefused?: boolean;
}

const DEFAULT_HOME = '/var/lib/vibmngr-runner';
const int = (v: string | undefined, d: number) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && v !== undefined && v !== '' ? n : d; };

/** A token file counts only when it holds text: missing, empty or whitespace-only means this machine has not joined. */
function hasToken(tokenFile: string): boolean {
  try { return readFileSync(tokenFile, 'utf8').trim().length > 0; } catch { return false; }
}

/** Settings from flags first, then the environment (VIBMNGR_SERVER, VIBMNGR_RUNNER_HOME, VIBMNGR_RUNNER_TOKEN_FILE, VIBMNGR_ADAPTER ...).
 *  The installer hands the one-time join code over in VIBMNGR_JOIN_CODE, because the process list shows flags.
 *  A code from the environment is used only while the token file holds no token; an explicit --join flag is always returned. */
export function configFromArgs(argv: string[], env: Record<string, string | undefined> = process.env): { config: RunnerConfig; join?: string; checkKey?: boolean } {
  const { values } = parseArgs({
    args: argv, strict: true,
    options: {
      server: { type: 'string' }, home: { type: 'string' }, 'token-file': { type: 'string' }, join: { type: 'string' }, adapter: { type: 'string' },
      name: { type: 'string' }, 'engineer-slots': { type: 'string' }, 'test-slots': { type: 'string' }, 'check-key': { type: 'boolean' },
    },
  });
  const server = values.server ?? env.VIBMNGR_SERVER;
  if (!server) throw new Error('Say where VibMngr is: --server https://... or the VIBMNGR_SERVER setting.');
  const home = resolve(values.home ?? env.VIBMNGR_RUNNER_HOME ?? DEFAULT_HOME);
  const tokenFile = resolve(values['token-file'] ?? env.VIBMNGR_RUNNER_TOKEN_FILE ?? join(home, 'token'));
  return {
    checkKey: values['check-key'],
    join: values.join ?? (hasToken(tokenFile) ? undefined : (env.VIBMNGR_JOIN_CODE || undefined)),
    config: {
      server, home, tokenFile,
      adapter: values.adapter ?? env.VIBMNGR_ADAPTER ?? null,
      engineerSlots: int(values['engineer-slots'] ?? env.VIBMNGR_ENGINEER_SLOTS, 1), testSlots: int(values['test-slots'] ?? env.VIBMNGR_TEST_SLOTS, 1),
      pollMs: int(env.VIBMNGR_POLL_MS, 3000), heartbeatMs: HEARTBEAT_SECONDS * 1000, name: values.name ?? env.VIBMNGR_RUNNER_NAME ?? hostname(),
    },
  };
}

/** Makes the folder if needed and checks it can be written; otherwise throws one plain sentence that names it and says what to do.
 *  `because` and `then` finish the sentence for the caller (joining by hand, or starting the runner). */
export function ensureWritableFolder(folder: string, because: string, then: string): void {
  try {
    mkdirSync(folder, { recursive: true });
    accessSync(folder, constants.W_OK);
  } catch {
    throw new Error(`I cannot write to the runner's folder ${folder}, ${because}. Choose a folder you may write to with --home DIR or the VIBMNGR_RUNNER_HOME setting, and ${then}.`);
  }
}

/** Trades a join code for the machine token and keeps it in the token file (readable by this user only). */
export async function joinServer(config: RunnerConfig, code: string): Promise<void> {
  // The code can be used once: make sure the token has somewhere to go before it is sent.
  ensureWritableFolder(dirname(config.tokenFile), 'so the join code has not been used', 'run the join again');
  let made;
  try {
    made = await RunnerClient.join(config.server, { code, name: config.name, os: platform(), cores: cpus().length, mem_mb: Math.round(totalmem() / 1048576), version: SENT_VERSION }, config.fetch);
  } catch (e) {
    if (somethingElseAnswers(e)) throw new Error(wrongAddressText(config.server)); // before Unreachable: a page is one too
    if (e instanceof Unreachable) {
      throw new Error(`VibMngr did not answer at ${config.server}. Check that the address is right and that VibMngr is running, then run the join again. If this code no longer works, make a new one with "Add a machine".`);
    }
    throw e; // an ApiError already carries the server's plain words
  }
  try {
    writeFileSync(config.tokenFile, `${made.token}\n`, { mode: 0o600 });
    chmodSync(config.tokenFile, 0o600);
  } catch {
    throw new Error(`This machine has joined, but its key could not be saved to ${config.tokenFile}, so the runner cannot start yet. Fix the problem (for example free disk space, or choose a path that is a file and not a folder), then make a new code with "Add a machine" and join again.`);
  }
}

/**
 * Whether the server still takes the key in the token file. It is asked once, about kept work, with an empty list, which
 * changes nothing: a hello or a claim could disturb the jobs of a runner that is still running. The server never locks
 * out a key it knows, so 429 is a refusal too. Anything else is thrown: then nobody can tell.
 */
async function keyAccepted(config: RunnerConfig): Promise<boolean> {
  const token = readFileSync(config.tokenFile, 'utf8').trim();
  hideOnConsole(token);
  try {
    await new RunnerClient({ baseUrl: config.server, token, spoolDir: '', fetch: config.fetch }).worktrees([]);
    return true;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 429)) return false;
    if (somethingElseAnswers(e)) throw new Error(wrongAddressText(config.server));
    throw e;
  }
}

/** `attempt` and `project`: the task and number of the attempt the job works on, when it works on one, and its project's folder name. */
interface Active { kind: ClaimedJob<JobPayload>['payload']['kind']; attempt?: string; project?: string; abort: AbortController; done: Promise<void> }

/** The server's data folder as hello or a claim gave it, or nothing when that is not an absolute path to a folder below the top one. */
const serverDataFolder = (sent: unknown): string | undefined => (typeof sent === 'string' && isAbsolute(sent) && resolve(sent) !== resolve('/') ? sent : undefined);

const attemptName = (taskId: string, n: number) => `${taskId}-a${n}`;

/** Why a report was not sent or kept: the error's code, or its message. Never the report itself. */
const reasonOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;

/**
 * A stretch of a job's log with the sign-ins in its addresses hidden, before the hider of known keys sees it. It finds an
 * address only when the whole of it stands in the stretch: joinSplitAddresses sees to that. A stretch can end with the
 * start of a known key, and the rest of that key comes with the next one. Where hiding the addresses would change that
 * start, it is left for the hider of keys: once changed, the hider would not know the key again and would let the rest of
 * it through.
 */
function hideInPiece(piece: string, keys: readonly string[]): string {
  const hidden = hideInAddresses(piece);
  const longest = keys.reduce((n, key) => Math.max(n, key.length), 0);
  let at = Math.max(0, piece.length - longest + 1);
  while (at < piece.length && !keys.some((key) => key.length > piece.length - at && key.startsWith(piece.slice(at)))) at++;
  return hidden.endsWith(piece.slice(at)) ? hidden : hideInAddresses(piece.slice(0, at)) + piece.slice(at);
}

/** The most of an unfinished word, or line, of a job's log that is held back to be hidden with what follows it. */
const MAX_HELD_LOG = 16 * 1024;
/**
 * How much of the end of an unfinished line longer than that stays held. A sign-in is looked for LOOKUP_REACH in front of
 * its '@', and as much again is room for what follows the '@': so git's message that begins in front of this is whole.
 */
const KEPT_OF_LONG_LINE = 2 * LOOKUP_REACH;

/**
 * Where an unfinished line too long to hold whole is cut: what stands in front is sent now, what follows stays held.
 * Never inside git's lookup message or a word: the cut moves to where that begins. Where this would hold more than
 * MAX_HELD_LOG, it moves to where that ends, so that it is sent whole. `word`: where the last word begins.
 */
function cutLongLine(text: string, word: number): number {
  const messages = lookupMessages(text);
  // A word is not followed back into a message: what stands behind one is taken as a word of its own.
  const ends = new Set(messages.map((message) => message.end));
  let cut = Math.min(word, text.length - KEPT_OF_LONG_LINE);
  for (;;) {
    let covering: { start: number; end: number } | undefined = messages.find((m) => m.start < cut && cut < m.end);
    if (!covering) {
      // Between two words, or right behind a message: nothing is cut apart here.
      if (ends.has(cut) || !/^\S\S$/.test(text.slice(cut - 1, cut + 1))) return cut;
      let start = cut;
      while (start > 0 && !/\s/.test(text[start - 1]!) && !ends.has(start)) start--;
      const space = cut + text.slice(cut).search(/\s/);
      covering = { start, end: Math.min(space, messages.find((m) => m.start >= cut)?.start ?? space) };
    }
    if (text.length - covering.start > MAX_HELD_LOG) return covering.end;
    cut = covering.start;
  }
}

/**
 * A job's log arrives in pieces cut anywhere, and an address is recognised only whole. So the last word, which may go on
 * in the next piece, is held back until white space ends it or the job ends. So is the whole of an unfinished line with an
 * '@', or with a name and ':' that may still get one, since git's message about a password holds spaces.
 *
 * Never more than MAX_HELD_LOG is held after a piece, however long a line grows, so each piece costs no more than a look
 * through that much and itself. A longer word goes out as it comes, and one with '://' is hidden from there to its end.
 * Of a longer line that may hold such a message the beginning goes out (cutLongLine) and its end stays.
 */
function joinSplitAddresses(keys: readonly string[]): { push(piece: string): string; flush(): string } {
  let held = '';
  // Set while a word that was too long to hold goes on. `end`: its last two characters, where a '://' may have begun.
  let long: { end: string; hidden: boolean } | undefined;
  /** More of the long word, as it may be sent. */
  const more = (text: string): string => {
    if (long!.hidden) return '';
    const joined = long!.end + text;
    const at = joined.indexOf('://');
    if (at < 0) {
      long!.end = joined.slice(-2);
      return hideInPiece(text, keys);
    }
    long!.hidden = true;
    return `${text.slice(0, at + 3 - long!.end.length)}***`;
  };
  return {
    push(piece) {
      let out = '', rest = piece;
      if (long) {
        const space = rest.search(/\s/);
        if (space < 0) return more(rest);
        out = more(rest.slice(0, space));
        rest = rest.slice(space);
        long = undefined;
      }
      const text = held + rest;
      let word = text.length;
      while (word > 0 && !/\s/.test(text[word - 1]!)) word--;
      if (text.length - word > MAX_HELD_LOG) {
        held = '';
        const at = text.indexOf('://', word);
        long = { end: text.slice(-2), hidden: at >= 0 };
        return out + (at < 0 ? hideInPiece(text, keys) : `${hideInPiece(text.slice(0, at + 3), keys)}***`);
      }
      const line = text.lastIndexOf('\n') + 1;
      const unfinished = text.slice(line);
      let cut = word;
      if (unfinished.includes('@') || mayBecomeLookup(unfinished)) {
        cut = unfinished.length <= MAX_HELD_LOG ? line : cutLongLine(text, word);
      }
      held = text.slice(cut);
      return out + hideInPiece(text.slice(0, cut), keys);
    },
    flush() {
      const last = hideInPiece(held, keys);
      held = '';
      long = undefined;
      return last;
    },
  };
}

/** What the log says where the server refused a piece for good. */
const LOG_REFUSED_NOTE = words('log_part_refused').plain;

export class Runner {
  readonly config: RunnerConfig;
  readonly client: RunnerClient;
  private home: RunnerHome;
  /** This runner's own key to the server, as read from the token file. Hidden from every job, never written anywhere. */
  private token?: string;
  private adapters: AdapterRegistry;
  private now: () => number;
  /** When old kept attempts were last looked for, by this runner's own clock. */
  private prunedAt: number;
  /** The ended attempts that cannot be removed now, by name. Each is said on the console once. */
  private stuck = new Map<string, KeptAttempt>();
  /** The list of them the server was last told, as JSON. */
  private told = '[]';
  /** How often a hello has made the server forget that list. */
  private forgotten = 0;
  private active = new Map<string, Active>();
  private connected = false;
  /** What the last hello that went through said about the sandbox. */
  private sandboxSaid?: SandboxReport['state'];
  /** The server refused this runner's token, and has answered no claim or heartbeat normally since. */
  private tokenRefused = false;
  /** The text of the lasting refusal (403) that was last met, until a claim or heartbeat is answered normally. */
  private forbidden?: string;
  /** The calls whose last answer came from something that is not VibMngr. It is said when the first one gets in here. */
  private wrongCalls = new Set<'hello' | 'claim' | 'heartbeat'>();
  /** When the first request failed since the server last answered one, and whether that absence has been said. */
  private awaySince?: number;
  private awaySaid = false;
  /** Where the server keeps its data: the last usable folder from a hello or a claimed job. Hidden from every job, never written anywhere. */
  private serverData?: string;
  /** How many of each it may run at once: as started, until the server says what the owner saved for this computer. */
  private slots: { engineers: number; tests: number };
  private stopped = false;
  private heartbeatTimer?: NodeJS.Timeout;
  private loopDone?: Promise<void>;
  private stopSignal = new AbortController();

  constructor(config: RunnerConfig) {
    this.config = config;
    this.slots = { engineers: config.engineerSlots, tests: config.testSlots };
    this.home = new RunnerHome(config.home);
    this.adapters = config.adapters ?? defaultAdapters();
    this.now = config.now ?? Date.now;
    this.prunedAt = this.now();
    const token = existsSync(config.tokenFile) ? readFileSync(config.tokenFile, 'utf8').trim() : undefined;
    if (token) hideOnConsole(token);
    this.token = token;
    this.client = new RunnerClient({ baseUrl: config.server, token, spoolDir: this.home.spoolDir(), fetch: this.watched(config.fetch ?? fetch), now: this.now });
  }

  /**
   * The way to the server, noting each request that was not answered, or was refused. A 2xx is noted by `heard` only,
   * once it is known to be VibMngr's: a sign-in page must not end an absence.
   */
  private watched(send: typeof fetch): typeof fetch {
    return async (input, init) => {
      let res: Response;
      try { res = await send(input, init); } catch (e) { this.noteAnswer(false); throw e; }
      if (!res.ok) this.noteAnswer(!NOT_READY.has(res.status));
      return res;
    };
  }

  /** A long absence is said once, and so is its end. A short one is a restart and says nothing. */
  private noteAnswer(answered: boolean) {
    const say = (code: 'runner_server_away' | 'runner_server_back') => {
      if (!this.config.quietWhenRefused) printError(words(code, { address: shownAddress(this.config.server) }).plain);
    };
    if (answered) {
      if (this.awaySaid) say('runner_server_back');
      this.awaySince = undefined;
      this.awaySaid = false;
      return;
    }
    this.awaySince ??= this.now();
    if (this.awaySaid || this.now() - this.awaySince < SAY_AWAY_AFTER_MS) return;
    this.awaySaid = true;
    say('runner_server_away');
  }

  /** Says hello: machine facts, what the providers here can do, what this runner still holds. Drops what the server says to drop. */
  async connect(): Promise<void> {
    const providers: ProviderReport[] = [];
    for (const a of this.adapters.all()) {
      const c = await a.check({}).catch((e: Error) => ({ ok: false, tech: e.message, plain: words('provider_check_failed').plain }));
      // The text of a check, passed or not, can be a tool's own output, with a sign-in in an address that no list knows.
      providers.push({ kind: a.kind, ...c, tech: hideForConsole(c.tech), edits: a.capabilities.edits });
    }
    const sandbox = this.sandboxReport();
    const req: HelloRequest = {
      version: SENT_VERSION, os: platform(), cores: cpus().length, mem_mb: Math.round(totalmem() / 1048576), providers,
      in_flight: this.held().map((job_id) => ({ job_id })), sandbox,
    };
    const res = await this.heard('hello', this.client.hello(req));
    this.sandboxSaid = sandbox.state;
    this.told = '[]'; // a hello clears the list of stuck attempts on the server
    this.forgotten++;
    for (const id of res.discard) this.active.get(id)?.abort.abort();
    this.keepServerData(res.data_folder);
    this.keepSlots(res);
    this.connected = true;
    this.startHeartbeat();
    await this.client.flush().catch(() => false);
  }

  /** What hello says about this machine's sandbox, looked up with the options its jobs run with. */
  private sandboxReport(): SandboxReport {
    const options = this.config.sandbox ?? {};
    const { sandboxed, tech } = sandboxStatus(options);
    const refuses = (options.platform ?? platform()) === 'linux' && !options.allowUnsandboxed;
    return { state: sandboxed ? 'on' : refuses ? 'refuses' : 'open', tech: tech.slice(0, MAX_SANDBOX_TECH) };
  }

  /**
   * The server hands no build or tests to a computer that said it refuses them, and hello is said only on connecting. So
   * while that stands, each heartbeat looks again, and a different answer makes the next claim say hello first.
   */
  private lookAgain() {
    if (this.sandboxSaid === 'refuses' && this.sandboxReport().state !== 'refuses') this.connected = false;
  }

  /** For hello and claim alike: a usable folder replaces the known one. An older server sends none, and nothing unusable stops the hiding. */
  private keepServerData(sent: unknown) {
    this.serverData = serverDataFolder(sent) ?? this.serverData;
  }

  /** For hello and heartbeat alike. A lower number stops nothing that runs: free() only offers no more until there is room. */
  private keepSlots(sent: MachineSlots) {
    const usable = (v: unknown, kept: number) => (Number.isInteger(v) && (v as number) >= 0 ? v as number : kept);
    this.slots = { engineers: usable(sent.engineer_slots, this.slots.engineers), tests: usable(sent.test_slots, this.slots.tests) };
  }

  private startHeartbeat() {
    if (this.heartbeatTimer || this.stopped) return;
    this.heartbeatTimer = setInterval(() => void this.beat(), this.config.heartbeatMs);
    this.heartbeatTimer.unref();
  }
  /** The jobs this runner still holds: the running ones first, then the ended ones whose result still waits to be sent. */
  private held(): string[] {
    return [...new Set([...this.active.keys(), ...this.client.unfinished()])].slice(0, MAX_LISTED_JOBS);
  }

  /** The attempts with a worktree here that no running job works on. */
  private idleAttempts(): KeptAttempt[] {
    const busy = new Set([...this.active.values()].map((a) => a.attempt));
    return keptAttempts(this.home).filter((k) => !busy.has(attemptName(k.task_id, k.n))).slice(0, MAX_KEPT_ATTEMPTS);
  }

  /**
   * Clears away the worktrees of attempts that are over. Their commits are kept under refs/attempts. So is what was not
   * committed when the attempt was still being built: a runner that was killed then had no chance to keep it.
   */
  private async clearEnded(): Promise<void> {
    await this.removeEnded();
    await this.tellStuck();
  }

  private async removeEnded(): Promise<void> {
    const kept = this.idleAttempts();
    if (!kept.length) return;
    const { discard = [] } = await this.client.worktrees(kept);
    for (const d of discard) {
      const which = `${d.project.key}/${attemptName(d.task_id, d.n)}`;
      // Each heartbeat tries a stuck one again, and what went wrong is said the first time only.
      const log = (text: string) => { if (!this.stuck.has(which)) printError(text.trim()); };
      // Each on its own: one that cannot be removed must not keep the others on the disk.
      try {
        await discardAttempt(this.home, { id: '', repo_url: null, ...d.project }, d.task_id, d.n, this.now(), log);
        this.stuck.delete(which);
      } catch (e) {
        if (this.stuck.has(which)) continue;
        this.stuck.set(which, { project: d.project.key, task_id: d.task_id, n: d.n });
        printError(`could not remove the worktree of task ${d.task_id}, attempt ${d.n} (project ${d.project.key}): ${(e as Error).message}`);
      }
    }
  }

  /** Tells the server which attempts cannot be removed, when that differs from what it was last told. */
  private async tellStuck(): Promise<void> {
    if (this.stuck.size) {
      // One whose folder has gone some other way is not stuck any more.
      const there = new Set(keptAttempts(this.home).map((k) => `${k.project}/${attemptName(k.task_id, k.n)}`));
      for (const which of this.stuck.keys()) if (!there.has(which)) this.stuck.delete(which);
    }
    const list = [...this.stuck.keys()].sort().slice(0, MAX_KEPT_ATTEMPTS).map((which) => this.stuck.get(which)!);
    const said = JSON.stringify(list);
    if (said === this.told) return;
    const before = this.forgotten;
    await this.client.worktrees([], list); // nothing is asked about, so the answer names nothing to remove
    if (before === this.forgotten) this.told = said;
  }

  /** Removes old kept attempts again once a day has passed: a runner can run for weeks. */
  private async pruneWhenDue(): Promise<void> {
    if (this.now() - this.prunedAt < PRUNE_EVERY_MS) return;
    this.prunedAt = this.now(); // noted before it starts, so two heartbeats never prune at once
    await pruneAllAttemptRefs(this.home, this.prunedAt).catch((e: Error) => printError(`removing old kept attempts: ${e.message}`));
  }

  /**
   * Before a build that goes on from kept work: an earlier attempt of its task may still have its worktree here (this
   * runner was killed, and no heartbeat has cleared it yet). The server has ended it, so its work is kept now.
   */
  private async keepLeftovers(p: BuildPayload, log: (text: string) => void): Promise<void> {
    const ref = { id: p.project.id, key: p.project.key, repo_url: null, main_branch: p.project.main_branch };
    const earlier = this.idleAttempts().filter((k) => k.project === safeName(ref.key) && k.task_id === safeName(p.task.id) && k.n < p.attempt.n);
    for (const k of earlier) {
      try { await discardAttempt(this.home, ref, p.task.id, k.n, this.now(), log); } catch (e) { log(`an earlier attempt could not be cleared away: ${(e as Error).message}\n`); }
    }
  }

  /**
   * A refused token is said once, in plain words, and not again while that refusal stands: the runner keeps asking, and
   * after several tries the server answers 429 instead. True when the error is part of the refusal, so nothing else is
   * to be printed. An answered claim or heartbeat ends it; a hello alone does not, since one follows every failure.
   */
  private refusedToken(e: unknown): boolean {
    if (!(e instanceof ApiError)) return false;
    if (e.status !== 401) return e.status === 429 && this.tokenRefused;
    if (!this.tokenRefused && !this.config.quietWhenRefused) printError(words('runner_token_refused').plain);
    this.tokenRefused = true;
    return true;
  }

  /**
   * A 403 does not go away by itself, so the same text is printed once while it stands. True when nothing is to be
   * printed: it was said already, or this runner is a quiet one. Like a refused token, a hello alone does not end it.
   */
  private saidForbidden(e: unknown): boolean {
    if (!(e instanceof ApiError) || e.status !== 403) return false;
    const said = this.forbidden === e.message;
    this.forbidden = e.message;
    return said || !!this.config.quietWhenRefused;
  }

  /**
   * The outcome of a hello, claim or heartbeat. An address where something else answers is said once for all three, and
   * again only after each call that was answered so has had another outcome. A quiet runner is told nothing new.
   */
  private async heard<T>(call: 'hello' | 'claim' | 'heartbeat', sent: Promise<T>): Promise<T> {
    try {
      const answer = await sent;
      this.wrongCalls.delete(call);
      this.noteAnswer(true);
      return answer;
    } catch (e) {
      if (!somethingElseAnswers(e) || this.config.quietWhenRefused) this.wrongCalls.delete(call);
      else {
        if (!this.wrongCalls.size) printError(wrongAddressText(this.config.server));
        this.wrongCalls.add(call);
      }
      throw e;
    }
  }

  /** A claim or heartbeat was answered normally: a refusal from before is over. */
  private accepted() {
    this.tokenRefused = false;
    this.forbidden = undefined;
  }

  /** One heartbeat: keeps the leases of the jobs it holds, obeys what the server says (stop a job), and tidies up. */
  async beat(): Promise<void> {
    try {
      const answer = await this.heard('heartbeat', this.client.heartbeat(this.held()));
      this.accepted();
      this.keepSlots(answer);
      const { commands } = answer;
      for (const c of commands) if (c.type === 'stop') this.active.get(c.job_id)?.abort.abort();
      this.lookAgain();
      await this.client.flush();
      await this.clearEnded(); // what is left over is asked about again at the next heartbeat
    } catch (e) {
      if (e instanceof Unreachable) this.connected = false; // the next claim says hello again
      else if (!this.wrongCalls.has('heartbeat') && !this.refusedToken(e) && !this.saidForbidden(e)) printError(`heartbeat: ${(e as Error).message}`);
    }
    await this.pruneWhenDue(); // on this machine only, so it is done with the server away too
  }

  private free() {
    const used = (kinds: string[]) => [...this.active.values()].filter((a) => kinds.includes(a.kind)).length;
    return { free_engineer_slots: Math.max(0, this.slots.engineers - used(['build', 'review', 'role'])), free_test_slots: Math.max(0, this.slots.tests - used(['checks', 'batch', 'bisect', 'deploy'])) };
  }

  /**
   * Asks for one job and starts it. Returns the started job, or null when nothing was handed out, when the runner is
   * stopping, or when every place is taken and a merge already runs here.
   */
  async claimOne(): Promise<Active | null> {
    if (!this.connected) await this.connect();
    if (this.stopped) return null; // stop() came while this was saying hello
    const room = this.free();
    // A merge needs no place, and the server hands out a queued one first. So with no place free it still asks: the
    // answer is a merge or nothing, and the server records why each task waits. Not while a merge already runs here:
    // a full computer merges one change at a time.
    if (room.free_engineer_slots + room.free_test_slots === 0 && [...this.active.values()].some((a) => a.kind === 'merge')) return null;
    const { job, data_folder } = await this.heard('claim', this.client.claim(room));
    this.accepted();
    if (!job) return null;
    this.keepServerData(data_folder); // before the job starts
    return this.start(job);
  }

  /** Test and one-shot use: claims one job and runs it to its end. True when there was a job. */
  async runOnce(): Promise<boolean> {
    const a = await this.claimOne();
    if (!a) return false;
    await a.done;
    return true;
  }

  private start(job: ClaimedJob<JobPayload>): Active {
    const abort = new AbortController();
    const p = job.payload;
    const change = p.kind === 'build' || p.kind === 'checks' || p.kind === 'review' || p.kind === 'merge' ? p : undefined;
    const attempt = change && attemptName(change.task.id, change.attempt.n);
    const project = change && safeName(change.project.key);
    const active: Active = { kind: p.kind, attempt, project, abort, done: Promise.resolve() };
    // One attempt has one worktree. A job may still be on it (the server hands a step out again when this computer has
    // slept): it is stopped, and the new job does not start its work before that one has ended.
    const earlier = change ? [...this.active.values()].filter((a) => a.attempt === attempt && a.project === project) : [];
    for (const a of earlier) a.abort.abort();
    this.active.set(job.id, active);
    // Claimed before stop() and answered after it: the job is ours now, so it runs already stopped and is reported.
    if (this.stopped) abort.abort();
    active.done = this.execute(job, abort, earlier.map((a) => a.done)).finally(() => { this.active.delete(job.id); });
    return active;
  }

  /** Runs one claimed job and reports it. `earlier`: the stopped jobs on the same attempt, which must end first. */
  private async execute(job: ClaimedJob<JobPayload>, abort: AbortController, earlier: Promise<void>[]): Promise<void> {
    // The key came with this job only. It goes to the provider through the environment and out of every text that is sent
    // back, and so do this runner's own token and the secrets of this machine's own settings, for every kind of job: git
    // and checks can print one too.
    const key = job.connection?.api_key;
    if (key) hideOnConsole(key);
    const secrets = new Set(hiddenForms([...machineSecrets(), ...(key ? [key] : []), ...(this.token ? [this.token] : [])]));
    const kind = job.payload.kind === 'checks' || job.payload.kind === 'merge' || job.payload.kind === 'batch' || job.payload.kind === 'bisect' || job.payload.kind === 'deploy' ? null : job.payload.role.provider_kind;
    const events: RunnerEvent[] = [];
    // One hider for the whole job: a key that arrives split across two log pieces is held until it can be told from other text.
    const hider = makeLogHider(secrets);
    // Before it, one holder for the addresses in them, which no list of keys knows.
    const joiner = joinSplitAddresses([...secrets]);
    let logged = 0, buffer = '';
    const flushLog = async () => {
      if (!buffer) return;
      const text = buffer; const offset = logged;
      buffer = '';
      // Only what the server took (or the spool kept) moves the offset, so a refused piece leaves no gap for the next text.
      try { logged += await this.client.log(job.id, offset, text); } catch (e) {
        logged += (e as { taken?: number }).taken ?? 0;
        printError(`log: ${(e as Error).message}`);
        // The dropped text leaves one plain line in its place, sent with the next flush. A refused note adds no second one.
        if (!text.includes(LOG_REFUSED_NOTE)) buffer = `${LOG_REFUSED_NOTE}\n${buffer}`;
      }
    };
    // A long job sends its log as it grows, one flush after another, so each flush starts at what the server holds.
    let flushing: Promise<void> = Promise.resolve();
    const env: JobEnv = {
      home: this.home, adapters: this.adapters, defaultAdapter: this.config.adapter, secrets: kind ? connectionEnvFor(kind, job.connection) : {},
      hide: [...secrets],
      emit: (e) => { events.push(e); }, log: (t) => {
        buffer += hider.push(joiner.push(t));
        if (buffer.length >= MAX_LOG_CHUNK) flushing = flushing.then(flushLog);
      }, signal: abort.signal, now: this.now,
      sandbox: this.config.sandbox, secretFiles: [this.config.tokenFile], serverData: this.serverData,
    };
    if (earlier.length) {
      env.log('An earlier run of the same change is still going on this computer. It is being stopped first.\n');
      flushing = flushing.then(flushLog); // sent now, so the log says why the job waits
      // To their very end, with their clearing away and their reports. A job stopped meanwhile runs on, already stopped.
      await Promise.allSettled(earlier);
    }
    let body: FinishRequest;
    // True when this runner is closing and stopped the job itself, not when the server said to stop one job.
    const closing = () => this.stopped && abort.signal.aborted;
    // What a project's commands print was hidden already, before it was cut to its end (`hide`): a key that a cut goes
    // through is not recognised here any more. The hiding below is for whole keys in every other text.
    try {
      if (job.payload.kind === 'build' && job.payload.resume) await this.keepLeftovers(job.payload, env.log);
      const result: JobResult = await runJob(env, job.payload);
      const schema = job.payload.kind === 'role' ? job.payload.schema : undefined;
      body = { result: hideResult(job.payload.kind, closing() ? cutOff(job.payload.kind, result) : result, secrets, schema) };
    } catch (e) {
      // The runner itself failed (not the change): the server counts it as an environment failure.
      // Its text can be git's own output, with a sign-in in an address that `secrets` does not know. hideForConsole hides
      // those on the whole text, and `secrets` then adds this job's own keys.
      const error = redact(hideForConsole((e as Error).message), secrets);
      env.log(`runner error: ${error}\n`);
      // A closing runner's own failure must not use up a try either, for the steps that can say so.
      const outcome = job.payload.kind === 'checks' ? 'could_not_run' : job.payload.kind === 'review' || job.payload.kind === 'merge' ? 'error' : undefined;
      body = closing() && outcome ? { result: cutOff(job.payload.kind, { outcome, detail: error.slice(0, 4000) } as JobResult) } : { error };
    }
    // What the two still held is text too, and goes out before the job ends.
    buffer += hider.push(joiner.flush()) + hider.flush();
    // The log and the events go before the finish, so the server has them when the job ends. Events that cannot be
    // reported (refused for good, or neither sent nor kept) do not hold the finish back: then the server has a finished
    // job with a gap. Nothing here throws: in the loop nobody waits for this job, so a throw would end the whole runner.
    await flushing;
    await flushLog();
    await flushLog(); // the note about a refused piece, once
    try { await this.client.events(job.id, hideEvents(events, secrets)); } catch (e) {
      printError(`reporting the events of job ${job.id}: ${reasonOf(e)}`);
    }
    const lost = (e: unknown) => printError(`reporting job ${job.id}: ${reasonOf(e)}`);
    try { await this.client.finish(job.id, body); } catch (e) {
      lost(e);
      // The server did not understand the result. Say so, so the job ends as an environment failure instead of waiting for its lease to run out.
      if (e instanceof ApiError && e.status === 400 && !('error' in body)) {
        await this.client.finish(job.id, { error: `The server refused this runner's result: ${e.message}` }).catch(lost);
      }
    }
  }

  /** The loop: ask for work, wait when none is handed out, and go quiet (spooling) while the server is away. */
  begin(): void {
    if (this.loopDone) return;
    this.stopped = false;
    this.loopDone = (async () => {
      this.prunedAt = this.now();
      await pruneAllAttemptRefs(this.home, this.prunedAt).catch(() => []);
      removeLeftoverTalks(this.home);
      if (!this.active.size) {
        removeLeftoverRuns(this.home);
        await removeLeftoverCheckouts(this.home);
      }
      while (!this.stopped) {
        try {
          const a = await this.claimOne();
          if (!a) await sleep(this.config.pollMs, this.stopSignal.signal);
        } catch (e) {
          const wrong = somethingElseAnswers(e) && !this.config.quietWhenRefused; // `heard` has said it
          this.connected = false;
          if (!wrong && !(e instanceof Unreachable) && !this.refusedToken(e) && !this.saidForbidden(e)) printError((e as Error).message);
          await sleep(Math.min(this.config.pollMs * 4, 30_000), this.stopSignal.signal);
        }
      }
    })();
  }

  /** Stops claiming, aborts what is running or still arriving, and waits for it to report. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopSignal.abort();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const a of this.active.values()) a.abort.abort();
    await this.loopDone; // a claim already sent may still bring a job
    await this.idle();
  }

  /** Waits until nothing is running. */
  async idle(): Promise<void> { while (this.active.size) await Promise.allSettled([...this.active.values()].map((a) => a.done)); }
}

async function main() {
  const { config, join: code, checkKey } = configFromArgs(process.argv.slice(2));
  // Before anything is sent, so no join code is used up. Exit code 1, never KEY_REFUSED_EXIT: the key was not asked about.
  if (hasSignIn(config.server)) {
    printError(words('runner_address_sign_in').plain);
    process.exitCode = 1;
    return;
  }
  if (code && !checkKey) {
    await joinServer(config, code);
    console.log(hideForConsole(`Joined ${config.server} as "${config.name}". The token is in ${config.tokenFile}. Start the runner again without a join code to begin.`));
    return;
  }
  if (!hasToken(config.tokenFile)) throw new Error(`This machine has not joined yet: ${config.tokenFile} is missing or empty. Run once with --join CODE, or with VIBMNGR_JOIN_CODE set (from "Add a machine").`);
  if (checkKey) {
    if (await keyAccepted(config)) return;
    printError(words('runner_token_refused').plain);
    process.exitCode = KEY_REFUSED_EXIT;
    return;
  }
  ensureWritableFolder(config.home, 'so the runner has not started', 'start it again');
  const runner = new Runner(config);
  runner.begin();
  // The heartbeat and the wait between claims do not hold the process open (so tests and stop() end at once). With no
  // job running nothing else does, and Node would end the runner a moment after it starts. This holds it until a stop.
  const stayAlive = setInterval(() => {}, 1 << 30);
  const quit = () => { void runner.stop().then(() => { clearInterval(stayAlive); process.exit(0); }); };
  process.on('SIGINT', quit); process.on('SIGTERM', quit);
  console.log(hideForConsole(`VibMngr runner "${config.name}" is running against ${config.server}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: Error) => { printError(e.message); process.exit(1); });
}
