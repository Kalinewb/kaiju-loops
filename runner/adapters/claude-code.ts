// Claude Code as a provider. Its command line, its settings file, its stream of messages and its model names are in
// this file and nowhere else (docs/ARCHITECTURE.md section 4, AGENTS.md rule 6). It signs in with the machine's own
// Claude Code login.
//
// The person's standing instructions (RoleRun.system) go in `--append-system-prompt`, which this Claude Code has, so
// they are added to its own system prompt and are not put in front of the piece of work.
//
// The working folder belongs to the repository, so its Claude settings, hooks and MCP servers are not loaded: hooks run
// outside Claude Code's sandbox, and an earlier change merged into the repository could add them.
//
// A run runs code an AI wrote, with the network, and every command it starts sees its environment. So neither a run nor
// the version check gets the runner's own, which can hold registry, cloud and runner keys. Each gets a short list from it
// (general settings, the proxy and certificate settings needed to reach the model, git's identity and config settings,
// and every ANTHROPIC_ and CLAUDE_ variable, which are Claude Code's own), and then the run's variables on top. A machine
// that signs in to Claude through another cloud's variables (such as AWS or Google ones) is not supported by this list.
//
// The environment of a run still holds secrets: the values of the run's variables, of the Claude variables whose names end
// in _KEY, _TOKEN or _PASSPHRASE, and of the owner's own request headers, and the passwords, tokens and keys in the
// addresses of the proxy and Claude variables, are taken out of every line before it is logged or read, and out of the
// error output before any of it is cut off. A _KEY or _TOKEN value, like a header value, counts only from 8 characters:
// people who point Claude Code at a local server put a placeholder such as 'ollama' there, and hiding that word would
// spoil logs and results, while a real key is much longer. A _PASSPHRASE is chosen by a person and can be short.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { removeThrowaway } from '../git.ts';
import { addressSecrets, hiddenForms, makeLogHider, proxySecrets, redact, shortEnv } from '../process.ts';
import { SandboxError } from '../sandbox.ts';
import type { Placed } from '../sandbox.ts';
import type { Access, LimitSeen, ModelInfo, ProviderAdapter, RoleResult, RoleRun, RunState, Spawner, Usage } from './types.ts';

export interface ClaudeCodeOptions {
  command?: string;
  /** Starts the version check. A run always starts through the Spawner in its RoleRun. */
  spawn?: Spawner;
  /** How long a process gets to end by itself before it is killed, or to close its output after it ended. */
  graceMs?: number;
}

const MODELS: ModelInfo[] = [
  { id: 'haiku', tier: 'small', label: 'Haiku' },
  { id: 'sonnet', tier: 'standard', label: 'Sonnet' },
  { id: 'opus', tier: 'strong', label: 'Opus' },
];
const CHECK_SECONDS = 15;
const GRACE_MS = 5000;
const LONGEST_TIMER_MS = 2_147_483_647;
/** Linux refuses one argument of 128 KiB or more. A longer prompt goes in on standard input. */
const LONGEST_ARGUMENT_BYTES = 100_000;
const STDERR_KEPT = 64 * 1024;
/** How much of the end of stderr is searched for a usage limit. */
const STDERR_END = 2000;
/** How Claude Code says that a usage limit stopped it: "You've hit your 5-hour limit · resets 7:40pm". */
const LIMIT_TEXT = /hit your [^.\n]*limit|usage limit/i;
/** The windows of a rate limit event, by the names used here. */
const WINDOWS = [['five_hour', 'five_hour'], ['seven_day', 'week']] as const;

/** What a run and the version check get from the runner's own environment, besides LC_ and Claude Code's variables. */
const KEPT_VARIABLES = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TZ', 'TERM', 'TMPDIR',
  // To reach the model on a network with a proxy or its own certificates.
  'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // gitEnv() leaves out its default identity when the runner has one here, so without these a run could not commit.
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM',
];
/** Claude Code's own settings. */
const CLAUDE_VARIABLE = /^(ANTHROPIC|CLAUDE)_/;
/** Of those, the ones whose value is a secret. */
const SECRET_NAME = /_(KEY|TOKEN|PASSPHRASE)$/;
/**
 * Of the others, the ones that name a model. A model's name can look like a token in front of an '@'
 * (claude-3-5-sonnet-v2@20241022), and it has to stay readable in logs and results.
 */
const MODEL_VARIABLE = /_MODEL(_|$)/;
/** The owner's own request headers, one 'Name: value' on each line. */
const HEADERS_VARIABLE = 'ANTHROPIC_CUSTOM_HEADERS';
/**
 * A shorter header value, or value of a _KEY or _TOKEN variable, is left as it is: it can be a word that results hold
 * too, such as the placeholder 'ollama' that a local server is given for a key. Real keys and tokens are much longer.
 */
const SHORTEST_SETTING_SECRET = 8;

const claudeVariables = (): string[] => Object.keys(process.env).filter((name) => CLAUDE_VARIABLE.test(name));

/** The values in the owner's headers, and what follows the first word of one such as 'Bearer abc...'. Not the names. */
function headerSecrets(headers: string): string[] {
  return headers.split('\n').flatMap((line) => {
    const colon = line.indexOf(':');
    if (colon < 0) return [];
    const value = line.slice(colon + 1).trim();
    const space = value.indexOf(' ');
    const token = space < 0 ? '' : value.slice(space + 1).trim();
    return [value, token].filter((s) => s.length >= SHORTEST_SETTING_SECRET);
  });
}

/** Every secret in Claude Code's variables of this machine, read now. */
export function claudeCodeSecrets(): string[] {
  return claudeVariables().flatMap((name) => {
    const value = process.env[name]!;
    if (SECRET_NAME.test(name)) return name.endsWith('_PASSPHRASE') || value.length >= SHORTEST_SETTING_SECRET ? [value] : [];
    // A model variable that holds an address is read like any other address.
    if (MODEL_VARIABLE.test(name) && !value.includes('://')) return [];
    return name === HEADERS_VARIABLE ? headerSecrets(value) : addressSecrets(value);
  });
}

/** The whole environment of a process started here: the short list from the runner's own, and `own` on top. */
const environmentWith = (own: Record<string, string>): Record<string, string> =>
  ({ ...shortEnv([...KEPT_VARIABLES, ...claudeVariables()]), ...own });

/** Never allowed, whatever the run may otherwise do. */
const DENIED = [
  'Bash(sudo:*)', 'Bash(git push:*)', 'Bash(git tag:*)', 'Bash(git merge:*)', 'Bash(git rebase:*)',
  'Bash(ssh:*)', 'Bash(scp:*)', 'Bash(curl:*)', 'Bash(wget:*)', 'Bash(npm install:*)', 'Bash(npx:*)',
  'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.gnupg/**)', 'Read(~/.claude.json)',
  // Where the Claude Code login is kept. What a run reads ends up in its log.
  'Read(~/.claude/.credentials.json)',
];

/**
 * When the folder is a linked worktree: its own git folder (<clone>/worktrees/<name>) and the clone's git folder. Read
 * from the two files git keeps for this, before the run starts and so before the run could change them.
 */
function linkedWorktree(folder: string): { own: string; clone: string } | undefined {
  try {
    const own = resolve(folder, /^gitdir: (.+)/.exec(readFileSync(join(folder, '.git'), 'utf8'))![1]!);
    return { own, clone: resolve(own, readFileSync(join(own, 'commondir'), 'utf8').trim()) };
  } catch {
    return undefined; // not a repository, or one that keeps its git folder inside itself
  }
}

/**
 * What the run's commands may write. A commit in a linked worktree writes into the clone, outside the working folder, so
 * a run that changes files gets those folders too, and no more of the clone: its config and hooks make git start
 * programs, and the runner runs git there later. They are also named as closed, with the files that say where the git
 * folders are, because /tmp is open and may hold them. A reading run has the whole clone closed.
 */
function writesFor(access: Access, cwd: string): { allowWrite: string[]; denyWrite?: string[] } {
  const allowWrite = [...access.writable, '/tmp'];
  const git = linkedWorktree(cwd);
  // Claude Code's sandbox lets commands write to the working folder unless told otherwise.
  if (access.mode === 'read') return { allowWrite, denyWrite: [cwd, ...(git ? [git.clone] : [])] };
  if (!git || !access.writable.includes(cwd)) return { allowWrite };
  const { own, clone } = git;
  return {
    allowWrite: [...allowWrite, join(clone, 'objects'), join(clone, 'refs'), join(clone, 'logs'), own],
    denyWrite: [join(clone, 'config'), join(clone, 'hooks'), join(cwd, '.git'), join(own, 'commondir'), join(own, 'gitdir')],
  };
}

/** The settings file of one run: what Claude Code may touch, from the run's Access. */
function settingsFor(access: Access, cwd: string): object {
  const has = (tool: Access['tools'][number]) => access.tools.includes(tool);
  const web = has('web') && access.network;
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      // Without the shell tool this must be off: it would let sandboxed commands run anyway.
      autoAllowBashIfSandboxed: has('shell'),
      filesystem: writesFor(access, cwd),
      // An empty list is no network. There is no entry for "any host", so with network the list is left to Claude
      // Code: the web tool is then allowed, and shell commands reach only hosts the machine's own settings name.
      ...(!access.network && { network: { allowedDomains: [] } }),
    },
    permissions: {
      denyInsteadOfPrompting: true,
      allow: [
        ...(has('read') ? ['Read', 'Grep', 'Glob'] : []),
        ...(has('edit') ? ['Edit', 'Write'] : []),
        ...(has('shell') ? ['Bash'] : []),
        ...(web ? ['WebFetch'] : []),
      ],
      // What the run was not given is denied too: the runner user's own settings could otherwise allow it.
      deny: [
        ...DENIED,
        ...(has('edit') ? [] : ['Edit', 'Write', 'NotebookEdit']),
        ...(has('shell') ? [] : ['Bash']),
        ...(web ? [] : ['WebFetch', 'WebSearch']),
      ],
    },
  };
}

/** In the login folder: the sign-in itself, which Claude Code renews while it works. */
const LOGIN_FILE = '.credentials.json';
/** In the login folder: what Claude Code reads when it starts. `local` can hold the program itself. */
const LOGIN_READONLY = [
  'settings.json', 'settings.local.json', 'CLAUDE.md', 'hooks', 'agents', 'commands', 'skills', 'plugins', 'rules', 'output-styles', 'local',
];

function realPath(path: string): string | undefined {
  try { return realpathSync(path); } catch { return undefined; }
}

/**
 * What a run sees of the machine's Claude Code login. The runner's sandbox hides ~/.claude behind an empty folder of the
 * run's own, and this puts back only what is named above. Session data, locks and whatever else is written there work
 * as usual and are gone when the run ends. That is on purpose: the owner's own sessions run or obey much of what is in
 * that folder (hooks, shell snapshots, memory), outside the sandbox, and a list of what to protect would miss some.
 *
 * ~/.claude.json is shown as a copy: a server command added to the real one would be run by those sessions too. The
 * copy leaves out the owner's servers and other projects, which a run does not use and which can hold keys.
 */
export function claudeCodeSignIn(home: string, scratch: string): Placed[] {
  const placed: Placed[] = [];
  const folder = realPath(join(home, '.claude'));
  for (const name of folder ? [LOGIN_FILE, ...LOGIN_READONLY] : []) {
    const to = join(folder!, name);
    const from = realPath(to);
    if (from) placed.push({ from, to, writable: name === LOGIN_FILE });
  }
  const config = realPath(join(home, '.claude.json'));
  if (config && statSync(config).isFile()) {
    let kept = {};
    try {
      const { mcpServers: _servers, projects: _projects, ...rest } = JSON.parse(readFileSync(config, 'utf8'));
      kept = rest;
    } catch { /* not valid: the run starts with an empty one */ }
    const copy = join(scratch, 'claude.json');
    writeFileSync(copy, JSON.stringify(kept), { mode: 0o600 });
    placed.push({ from: copy, to: config, writable: true });
  }
  return placed;
}

/** The repository's written rules for agents, at the top of the working folder. */
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md'];

/**
 * The person's instructions, with a sentence that names the repository's rule files. Leaving out the project's settings
 * may also stop Claude Code from reading CLAUDE.md by itself. The files are named, never copied in.
 */
function instructionsFor(r: RoleRun): string {
  const there = RULE_FILES.filter((name) => statSync(join(r.cwd, name), { throwIfNoEntry: false })?.isFile());
  if (!there.length) return r.system;
  const sentence = `Before you start, read ${there.join(' and ')} in the working folder and follow what ${there.length > 1 ? 'they say' : 'it says'}.`;
  return r.system ? `${r.system}\n\n${sentence}` : sentence;
}

function argumentsFor(r: RoleRun, settingsFile: string, promptOnStdin: boolean): string[] {
  const system = instructionsFor(r);
  return [
    '-p', ...(promptOnStdin ? [] : [r.prompt]),
    '--output-format', 'stream-json', '--verbose',
    '--model', r.model,
    '--effort', r.effort,
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    // Only the runner user's own settings and this run's file, and no MCP server that the folder names.
    '--setting-sources', 'user',
    '--strict-mcp-config',
    '--settings', settingsFile,
    ...(system ? ['--append-system-prompt', system] : []),
    ...(r.budget.maxUsd === undefined ? [] : ['--max-budget-usd', String(r.budget.maxUsd)]),
    ...(r.output ? ['--json-schema', JSON.stringify(r.output.schema)] : []),
  ];
}

interface Ended {
  code: number | null;
  /** Why the program could not be started. */
  error?: string;
  /** The start of what was written there. */
  stderr: string;
  /** Its last lines, however much came before them. */
  stderrEnd?: string;
  /** Set when this file ended the process. */
  stopped?: 'aborted' | 'timeout';
}

/**
 * Reads a started process to its end, one line of output at a time, and ends it when the signal aborts or the time
 * runs out. It is started in its own process group, so that what it started ends with it.
 *
 * The `secrets` are taken out of the error output as it arrives, and only then is its start or its end cut off: a cut
 * through a secret would leave a part of it that is no longer recognised.
 */
function follow(child: ChildProcess, o: { seconds: number; graceMs: number; signal?: AbortSignal; secrets: string[]; onLine: (line: string) => void }): Promise<Ended> {
  return new Promise((done) => {
    let pending = '';
    let stderr = '';
    let stderrEnd = '';
    const errors = makeLogHider(o.secrets);
    const keepErrors = (text: string) => {
      if (stderr.length < STDERR_KEPT) stderr += text;
      stderrEnd = (stderrEnd + text).slice(-STDERR_END);
    };
    let error: string | undefined;
    let stopped: Ended['stopped'];
    let finished = false;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const signalAll = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) { process.kill(-child.pid, signal); return; }
      } catch { /* it has no group of its own, or is already gone */ }
      child.kill(signal);
    };
    const stop = (why: 'aborted' | 'timeout') => {
      if (stopped) return;
      stopped = why;
      signalAll('SIGTERM');
      killTimer = setTimeout(() => signalAll('SIGKILL'), o.graceMs);
    };
    const onAbort = () => stop('aborted');
    const deadline = setTimeout(() => stop('timeout'), Math.min(Math.max(0, o.seconds * 1000), LONGEST_TIMER_MS));
    o.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      o.signal?.removeEventListener('abort', onAbort);
      if (stopped) signalAll('SIGKILL'); // whatever in the group did not end when asked
      if (pending) o.onLine(pending);
      keepErrors(errors.flush());
      done({ code, error, stderr, stderrEnd, stopped });
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) o.onLine(line);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => keepErrors(errors.push(chunk)));
    child.on('error', (e: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return; // a signal that could not be sent; the end still comes
      error = e.code ?? e.message;
      finish(null);
    });
    // Something the process left behind can hold its output open for ever.
    child.on('exit', () => { drainTimer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, o.graceMs); });
    child.on('close', (code) => finish(code));
    if (o.signal?.aborted) onAbort();
  });
}

const firstLine = (text: string): string => text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';

/**
 * What is hidden for a run: the value of every variable of the run, and every secret of the runner's Claude and proxy
 * variables, also as it is written inside JSON.
 */
const secretsFor = (env: Record<string, string>): string[] =>
  hiddenForms([...Object.values(env), ...claudeCodeSecrets(), ...proxySecrets()]);

/** A line of the stream as a message. Blank and other lines are none. */
function messageIn(line: string): Record<string, any> | undefined {
  try {
    return JSON.parse(line) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Keeps what a rate limit event says about each window. A later event replaces an earlier one. */
function noteLimits(message: Record<string, any>, seen: Map<LimitSeen['window'], LimitSeen>): void {
  const windows = message.rate_limit_info?.unifiedWindows;
  for (const [theirs, window] of WINDOWS) {
    const { utilization, resetsAt } = windows?.[theirs] ?? {};
    if (typeof utilization !== 'number' || !Number.isFinite(utilization)) continue;
    const usedPct = Math.min(100, Math.max(0, Math.round(utilization * 1000) / 10));
    // Their reset time is in seconds.
    seen.set(window, { window, usedPct, ...(count(resetsAt) && { resetsAt: Math.round(resetsAt * 1000) }) });
  }
}

/** The line of a text that says a usage limit was hit. */
const limitLine = (text: string): string | undefined => text.split('\n').find((l) => LIMIT_TEXT.test(l))?.trim();

/** Which limit stopped the run, from Claude Code's sentence about it and the events that came before. */
function limitFrom(said: string, seen: Map<LimitSeen['window'], LimitSeen>): NonNullable<RoleResult['limit']> {
  const window = /5-hour|session/i.test(said) ? 'five_hour' : /weekly|opus|sonnet/i.test(said) ? 'week' : 'quota';
  // The clock time in the sentence names no day or time zone, so only an event's reset time is used.
  const resetsAt = window === 'quota' ? undefined : seen.get(window)?.resetsAt;
  const name = { five_hour: '5-hour', week: 'weekly', quota: 'unnamed' }[window];
  return { window, ...(resetsAt && { resetsAt }), tech: `Claude Code stopped at a usage limit (${name} window) and said: ${said}` };
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function usageOf(result: Record<string, any>): Usage {
  const u = result.usage ?? {};
  return {
    tokensIn: count(u.input_tokens),
    tokensOut: count(u.output_tokens),
    tokensCache: count(u.cache_read_input_tokens) + count(u.cache_creation_input_tokens),
    costUsd: typeof result.total_cost_usd === 'number' ? result.total_cost_usd : undefined,
    costEstimated: false,
  };
}

/** What kind of failure an error result is. */
function stateOfError(result: Record<string, any>): RunState {
  if (result.subtype === 'error_max_budget_usd') return 'budget';
  // Before the next case: a run refused for a usage limit may not have got to work either.
  if (LIMIT_TEXT.test(errorText(result))) return 'limit';
  // The run never got to work (not signed in, a login that ran out, no connection): nothing was spent or written.
  // That is this machine's trouble and not the task's, so it must not count as an attempt.
  const neverWorked = result.terminal_reason === 'api_error' && !result.total_cost_usd && !count(result.usage?.output_tokens);
  return neverWorked ? 'env_failed' : 'error';
}

function errorText(result: Record<string, any>): string {
  if (typeof result.result === 'string' && result.result.trim()) return result.result;
  const errors = Array.isArray(result.errors) ? result.errors.filter((e) => typeof e === 'string').join('; ') : '';
  return errors || `Claude Code ended with an error and no message (${result.subtype ?? 'no kind given'}).`;
}

export function createClaudeCodeAdapter(options: ClaudeCodeOptions = {}): ProviderAdapter {
  const command = options.command ?? 'claude';
  const startCheck: Spawner = options.spawn ?? ((cmd, args, o) => spawn(cmd, args, o));
  const graceMs = options.graceMs ?? GRACE_MS;

  async function check(env: Record<string, string>): Promise<{ ok: boolean; tech: string; plain: string }> {
    const secrets = secretsFor(env);
    const hide = (text: string) => redact(text, secrets);
    let version = '';
    let ended: Ended;
    try {
      const child = startCheck(command, ['--version'], { env: environmentWith(env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      ended = await follow(child, { seconds: CHECK_SECONDS, graceMs, secrets, onLine: (line) => { version ||= line.trim(); } });
    } catch (e) {
      ended = { code: null, error: (e as NodeJS.ErrnoException).code ?? (e as Error).message, stderr: '' };
    }
    if (!ended.error && !ended.stopped && ended.code === 0) {
      return { ok: true, tech: hide(`${command} --version: ${version || 'no output'}`), plain: 'Claude Code is installed on this machine.' };
    }
    const why = ended.error ?? (ended.stopped ? `no answer within ${CHECK_SECONDS} seconds` : `exit code ${ended.code}`);
    const said = firstLine(ended.stderr);
    return {
      ok: false,
      tech: hide(`${command} --version failed: ${why}${said ? `: ${said}` : ''}`),
      plain: ended.error === 'ENOENT' ? 'Claude Code is not installed on this machine.' : 'Claude Code does not start on this machine.',
    };
  }

  async function run(r: RoleRun): Promise<RoleResult> {
    const started = performance.now();
    const secrets = secretsFor(r.env);
    const hide = (text: string) => redact(text, secrets);
    let result: Record<string, any> | undefined;
    const seen = new Map<LimitSeen['window'], LimitSeen>();

    const finish = (state: RunState, text: string, exitCode?: number | null): RoleResult => {
      if (state !== 'ok') r.log(`${state}: ${hide(text)}\n`);
      return {
        state,
        text: hide(text),
        ...(state === 'ok' && result?.structured_output !== undefined && { structured: result.structured_output }),
        usage: result ? usageOf(result) : { tokensIn: 0, tokensOut: 0, costEstimated: false },
        ...(state === 'limit' && { limit: limitFrom(limitLine(hide(text))!, seen) }),
        limitsSeen: WINDOWS.flatMap(([, window]) => seen.get(window) ?? []),
        durationMs: typeof result?.duration_ms === 'number' ? result.duration_ms : Math.round(performance.now() - started),
        ...(typeof exitCode === 'number' && { exitCode }),
      };
    };

    if (r.signal.aborted) return finish('aborted', 'The run was stopped before Claude Code was started.');

    let folder: string | undefined;
    let ended: Ended;
    try {
      // Next to the working folder, not in the temporary folder: the runner's sandbox gives a run a private /tmp, where
      // the file would not be seen. The run may not write here either. The sandbox shows a run only what carries the name
      // of its working folder (runner/run-sandbox.ts).
      const cwd = resolve(r.cwd);
      folder = mkdtempSync(join(dirname(cwd), `.claude-run-${basename(cwd)}-`));
      const settingsFile = join(folder, 'settings.json');
      writeFileSync(settingsFile, JSON.stringify(settingsFor(r.access, r.cwd), null, 2), { mode: 0o600 });
      // A prompt that starts with a dash would be read as a flag.
      const onStdin = r.prompt.startsWith('-') || Buffer.byteLength(r.prompt) > LONGEST_ARGUMENT_BYTES;
      const child = r.spawn(command, argumentsFor(r, settingsFile, onStdin), {
        cwd: r.cwd, env: environmentWith(r.env), stdio: [onStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true,
      });
      if (onStdin) {
        child.stdin?.on('error', () => { /* it ended without reading its input */ });
        child.stdin?.end(r.prompt);
      }
      ended = await follow(child, {
        seconds: r.budget.maxSeconds, graceMs, signal: r.signal, secrets,
        onLine: (raw) => {
          const line = hide(raw);
          r.log(`${line}\n`);
          const message = messageIn(line);
          if (message?.type === 'result') result = message;
          else if (message?.type === 'rate_limit_event') noteLimits(message, seen);
        },
      });
    } catch (e) {
      // The sandbox refused, so nothing ran: a result here would be recorded as a run, and would blame Claude Code.
      if (e instanceof SandboxError) throw e;
      return finish('env_failed', `Claude Code could not be started: ${(e as Error).message}`);
    } finally {
      // A folder that will not go must not take the place of the answer. The next start of the runner clears it.
      if (folder) removeThrowaway(folder, (text) => r.log(hide(text)));
    }

    const { code } = ended;
    if (ended.stopped === 'aborted') return finish('aborted', 'The run was stopped before it finished.', code);
    // An answer that had already arrived when the time ran out still counts.
    if (!result) {
      const limited = limitLine(ended.stderrEnd ?? '');
      if (limited) return finish('limit', limited, code);
      if (ended.stopped === 'timeout') return finish('timeout', `Claude Code did not finish within ${r.budget.maxSeconds} seconds.`, code);
      if (ended.error) return finish('env_failed', `Claude Code could not be started: ${command} (${ended.error})`);
      return finish('env_failed', firstLine(ended.stderr) || `Claude Code ended without an answer (exit code ${code}).`, code);
    }
    if (result.is_error) return finish(stateOfError(result), errorText(result), code);
    return finish('ok', typeof result.result === 'string' ? result.result : '', code);
  }

  return {
    kind: 'claude-code',
    capabilities: { edits: true, shell: true, structured: true, reportsCost: true, reportsLimits: true },
    models: () => MODELS,
    check,
    run,
  };
}
