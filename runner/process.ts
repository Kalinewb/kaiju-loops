// Running programs for the runner (git, the task's check commands), and the small tools around that. Git runs on this
// machine as it is; a check command is started through the spawner that runner/checks.ts is given. Provider adapters
// never use this: they start their processes through the Spawner they are given.
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { Spawner } from './adapters/types.ts';

/**
 * A short environment for a program that must not see the runner's own: of these names the ones that are set now, and
 * every LC_ variable. Nothing else of the runner's environment is in it.
 */
export function shortEnv(names: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...names, ...Object.keys(process.env).filter((k) => k.startsWith('LC_'))]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

const DEFAULT_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: 'VibMngr runner', GIT_AUTHOR_EMAIL: 'runner@vibmngr.invalid',
  GIT_COMMITTER_NAME: 'VibMngr runner', GIT_COMMITTER_EMAIL: 'runner@vibmngr.invalid',
};
/** The environment every git call gets: no prompts, and an identity when the machine has none in its environment. */
export function gitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const identity: Record<string, string> = {};
  for (const [k, v] of Object.entries(DEFAULT_IDENTITY)) if (!process.env[k]) identity[k] = v;
  return { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', ...identity, ...extra, GIT_NO_REPLACE_OBJECTS: '1' };
}

/** How long the output of a program that has ended (or been stopped) gets to drain before what still holds it is stopped. */
const EXIT_GRACE_MS = 1000;

export interface ExecResult { code: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; error?: string }
export interface ExecOptions {
  cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string; signal?: AbortSignal; maxBytes?: number;
  /** Starts the program in place of node's own spawn. `env` is then the whole environment: nothing of the runner's is added. */
  spawn?: Spawner;
}

/**
 * Runs a program and collects its output (the end of it when it is long). Never rejects: a program that could not start
 * comes back with `error` set and `code` null, so the caller can tell "could not run" from "ran and failed".
 */
export function exec(command: string, args: string[], o: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const max = o.maxBytes ?? 256 * 1024;
    let child: ChildProcess;
    try {
      // A new process group, so a timeout can stop the whole tree a shell started.
      const env = o.spawn ? { ...o.env } : { ...process.env, ...o.env };
      child = (o.spawn ?? spawn)(command, args, { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) { resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, error: (e as Error).message }); return; }
    let stdout = '', stderr = '', timedOut = false, error: string | undefined, done = false;
    const keep = (s: string, add: Buffer) => { const t = s + add.toString('utf8'); return t.length > max ? t.slice(t.length - max) : t; };
    child.stdout?.on('data', (b: Buffer) => { stdout = keep(stdout, b); });
    child.stderr?.on('data', (b: Buffer) => { stderr = keep(stderr, b); });
    const killTree = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } } };
    let grace: NodeJS.Timeout | undefined, exited: { code: number | null; signal: string | null } | undefined;
    const finish = (code: number | null, signal: string | null) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ code, signal, stdout, stderr, timedOut, error });
    };
    // The program is gone (it exited, or it was stopped) but something it started may still hold its output open, and
    // 'close' waits for every holder. Give the output a moment to drain, stop what is left in the group, close the pipes.
    const afterExit = () => {
      if (done || grace) return;
      grace = setTimeout(() => {
        killTree();
        for (const s of [child.stdout, child.stderr, child.stdin]) s?.destroy();
        finish(exited?.code ?? null, exited?.signal ?? null);
      }, EXIT_GRACE_MS);
    };
    const stop = () => { killTree(); afterExit(); };
    const timer: NodeJS.Timeout | undefined = o.timeoutMs ? setTimeout(() => { timedOut = true; stop(); }, o.timeoutMs) : undefined;
    const onAbort = () => stop();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    if (o.signal?.aborted) stop();
    child.on('error', (e) => { error = e.message; finish(null, null); });
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      // A program that ended by itself did not run out of time, whatever it left behind.
      if (timer && !timedOut) clearTimeout(timer);
      afterExit();
    });
    child.on('close', (code, signal) => finish(code, signal));
    child.stdin?.on('error', () => { /* the program did not read its input */ });
    child.stdin?.end(o.input ?? '');
  });
}

/**
 * The Spawner for a machine without a sandbox. THIS IS A PASS-THROUGH: it applies no sandbox, so an adapter's own
 * permissions are the only limit on what a run can touch. runner/sandbox.ts decides when it is used: on macOS and
 * Windows, and on Linux without bubblewrap only for a run that changes no files. sandboxStatus() there says so.
 */
export const passThroughSpawner: Spawner = (command: string, args: string[], options: SpawnOptions): ChildProcess =>
  spawn(command, args, { ...options, env: { ...gitEnv(), ...(options.env ?? process.env) } });

/** Runs `fn` after every earlier call with the same key has finished: one at a time per repository. */
const queues = new Map<string, Promise<unknown>>();
export function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

/** Text with every secret value replaced, for logs and error messages. */
export function redact(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join('***');
  return out;
}

/** What a log hider is: the next piece in, the text that is safe to send now out; `flush` gives back what was held. */
export interface LogHider { push(piece: string): string; flush(): string }

/**
 * A hider for a stream of log pieces. A secret that starts at the end of one piece and goes on in the next is still
 * hidden: the end of a piece that could be the start of a secret (at most the longest secret's length minus 1) is held
 * back and joined to the next piece. Nothing is dropped and the order is kept; `flush` returns what is still held.
 */
export function makeLogHider(secrets: Iterable<string>): LogHider {
  const list = [...secrets].filter((s) => s.length >= 4);
  const keep = list.reduce((n, s) => Math.max(n, s.length - 1), 0);
  let held = '';
  return {
    push(piece) {
      const out = redact(held + piece, list);
      held = '';
      for (let k = Math.min(keep, out.length); k >= 1; k--) {
        const tail = out.slice(out.length - k);
        if (list.some((s) => s.length > k && s.startsWith(tail))) { held = tail; return out.slice(0, out.length - k); }
      }
      return out;
    },
    flush() {
      const rest = redact(held, list);
      held = '';
      return rest;
    },
  };
}

/** A copy of any JSON value with every secret replaced in every string in it (object keys are left alone). */
export function redactDeep<T>(value: T, secrets: Iterable<string>): T {
  const list = [...secrets];
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redact(v, list);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const t = setTimeout(done, ms); t.unref?.();
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});
