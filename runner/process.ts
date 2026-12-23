// Running programs for the runner (git, the task's check commands), and the small tools around that. Git runs on this
// machine as it is; a check command is started through the spawner that runner/checks.ts is given. Provider adapters
// never use this: they start their processes through the Spawner they are given.
// Hiding secrets lives in runner/hide-secrets.ts: new code imports it from there, not from here.
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { Spawner } from './adapters/types.ts';
import { makeLogHider } from './hide-secrets.ts';

// Passed on for the files that import them from here.
export { addressSecrets, hiddenForms, makeLogHider, proxySecrets, redact, redactDeep } from './hide-secrets.ts';
export type { LogHider } from './hide-secrets.ts';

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

export interface ExecResult {
  code: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; error?: string;
  /** With `hide`: the same output with those texts hidden. Use these for everything that is written down or sent. */
  hidden?: { stdout: string; stderr: string };
}
export interface ExecOptions {
  cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string; signal?: AbortSignal; maxBytes?: number;
  /** Starts the program in place of node's own spawn. `env` is then the whole environment: nothing of the runner's is added. */
  spawn?: Spawner;
  /**
   * Texts to hide, such as keys. They are hidden as the output arrives and only then is its end kept (`hidden`): a cut
   * through a key would leave a rest of it that is no longer recognised.
   */
  hide?: readonly string[];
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
    let timedOut = false, error: string | undefined, done = false;
    const out = collector(max, o.hide), err = collector(max, o.hide);
    child.stdout?.on('data', (b: Buffer) => { out.push(b); });
    child.stderr?.on('data', (b: Buffer) => { err.push(b); });
    const killTree = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } } };
    let grace: NodeJS.Timeout | undefined, exited: { code: number | null; signal: string | null } | undefined;
    const finish = (code: number | null, signal: string | null) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      o.signal?.removeEventListener('abort', onAbort);
      const stdout = out.end(), stderr = err.end();
      const hidden = o.hide ? { hidden: { stdout: stdout.hidden, stderr: stderr.hidden } } : {};
      resolve({ code, signal, stdout: stdout.text, stderr: stderr.text, timedOut, error, ...hidden });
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
 * One stream of a program's output as it arrives, its end kept: `text` as it was printed and, with `hide`, `hidden`. A
 * character that arrives in two pieces is put together first, or a key that holds it would not be recognised.
 */
function collector(max: number, hide: readonly string[] | undefined) {
  const decoder = new StringDecoder('utf8');
  const hider = hide ? makeLogHider(hide) : null;
  const keep = (s: string, add: string) => { const t = s + add; return t.length > max ? t.slice(t.length - max) : t; };
  let text = '', hidden = '';
  const add = (piece: string) => {
    text = keep(text, piece);
    if (hider) hidden = keep(hidden, hider.push(piece));
  };
  return {
    push: (b: Buffer) => add(decoder.write(b)),
    end: () => {
      add(decoder.end());
      if (hider) hidden = keep(hidden, hider.flush());
      return { text, hidden };
    },
  };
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

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const t = setTimeout(done, ms); t.unref?.();
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});
