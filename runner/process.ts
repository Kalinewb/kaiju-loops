// Running programs for the runner itself (git, the task's check commands), and the small tools around that.
// Provider adapters never use this: they start their processes through the Spawner they are given.
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { Spawner } from './adapters/types.ts';

const DEFAULT_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: 'VibMngr runner', GIT_AUTHOR_EMAIL: 'runner@vibmngr.invalid',
  GIT_COMMITTER_NAME: 'VibMngr runner', GIT_COMMITTER_EMAIL: 'runner@vibmngr.invalid',
};
/** The environment every git call gets: no prompts, and an identity when the machine has none in its environment. */
export function gitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const identity: Record<string, string> = {};
  for (const [k, v] of Object.entries(DEFAULT_IDENTITY)) if (!process.env[k]) identity[k] = v;
  return { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true', ...identity, ...extra };
}

export interface ExecResult { code: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; error?: string }
export interface ExecOptions { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string; signal?: AbortSignal; maxBytes?: number }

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
      child = spawn(command, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) { resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, error: (e as Error).message }); return; }
    let stdout = '', stderr = '', timedOut = false, error: string | undefined, done = false;
    const keep = (s: string, add: Buffer) => { const t = s + add.toString('utf8'); return t.length > max ? t.slice(t.length - max) : t; };
    child.stdout?.on('data', (b: Buffer) => { stdout = keep(stdout, b); });
    child.stderr?.on('data', (b: Buffer) => { stderr = keep(stderr, b); });
    const killTree = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } } };
    const timer = o.timeoutMs ? setTimeout(() => { timedOut = true; killTree(); }, o.timeoutMs) : undefined;
    const onAbort = () => killTree();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    if (o.signal?.aborted) killTree();
    const finish = (code: number | null, signal: string | null) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ code, signal, stdout, stderr, timedOut, error });
    };
    child.on('error', (e) => { error = e.message; finish(null, null); });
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

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(done, ms); t.unref?.();
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});
