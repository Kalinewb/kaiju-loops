// Runs the commands that say a task is done. Each check is `{cmd, expect}`: `exit0` passes when the command exits 0;
// `contains:<text>` passes when what the command printed (output and errors together) holds that text, whatever its exit.
// "Could not run" is not "failed": a command that cannot start, or that runs past its time, says nothing about the change.
// Nor does one the system stopped. When that happens to a program inside `sh -c`, the shell ends with 128 plus the
// signal's number (the sandbox program passes that on) and no signal is seen here, so two such numbers are read as
// stopped: 137 (killed at once, as for lack of memory) and 143 (asked to stop, as when the computer shuts down). Other
// numbers stay failures, also 134 and 139: a program that crashes by itself is the change's fault.
// Nor does one whose sandbox did not start, which only the sandbox can tell (sandboxStartFailure in runner/sandbox.ts).
// Two settings save and steady test runs, both off unless asked for: `cacheDir` skips a command that already passed on
// these files (the full suite always runs), and `rerun` runs a failed command again up to twice before it counts.
// A check runs code that nobody has reviewed yet, so every command starts in the sandbox the caller gives
// (runner/run-sandbox.ts) with a short environment. The runner's own git commands here stay outside it.
// The output is cut to its end in several places, so keys (`hide`) and the sign-ins in addresses are hidden before that.
// What a command really printed is used for one thing only: to judge whether it passed.
import type { ChildProcess } from 'node:child_process';
import type { CheckRunReport, CheckSpec, ChecksResult, NotRunCause } from '../shared/runner-api.ts';
import type { Spawner } from './adapters/types.ts';
import { parseExpect } from '../shared/runner-api.ts';
import { hideInAddresses } from './console.ts';
import { isCleanTree, openPassCache } from './pass-cache.ts';
import { exec, redact, shortEnv } from './process.ts';
import type { ExecResult } from './process.ts';
import { SandboxError, sandboxStartFailure } from './sandbox.ts';
import type { SandboxStatus, StartReportOptions } from './sandbox.ts';

export interface CheckRun { report: CheckRunReport; output: string }
export interface ChecksOutcome {
  result: ChecksResult;
  runs: CheckRun[];
}

/**
 * Makes what the commands in one folder are started with. Throws (a SandboxError where the machine cannot keep them in)
 * when none may run. Without a status the job log says nothing about it.
 */
export type CheckSandbox = (cwd: string) => Promise<{ spawn: Spawner; status?: SandboxStatus; /** One more line for the job log, such as whether the internet is on. */ note?: string }>;

export interface RunChecksOptions {
  cwd: string;
  sandbox: CheckSandbox;
  /** The longest one command may run. */
  timeoutS: number;
  treeSha?: string | null;
  layer?: CheckRunReport['layer'];
  signal?: AbortSignal;
  /** Lets a test run with a fixed clock. */
  clock?: () => number;
  /** Told each line of what ran, for the job log. */
  log?: (text: string) => void;
  /** Where passes are kept, one folder per project. Without it nothing is kept or skipped. */
  cacheDir?: string;
  /** Run a failed command again, up to twice. A pass then counts, and is reported as flaky. */
  rerun?: boolean;
  /** What the job log calls these commands; 'checks' when left out. */
  label?: string;
  /** The commit the files must stay on. When given, HEAD is read after each command that ran; a command that moved it fails the checks. */
  expectedCommit?: string;
  /** Texts to hide, such as keys, in everything that is written down or given back. */
  hide?: readonly string[];
}

const RERUNS = 2;

const KEPT_VARIABLES = ['PATH', 'HOME', 'USER', 'LANG', 'TZ', 'TERM'];

/** The whole environment of a check: a short list from the runner's own, so that no key or setting of the runner goes in. */
function checkEnv(): Record<string, string> {
  return { ...shortEnv(KEPT_VARIABLES), CI: '1' };
}

const tail = (s: string, n = 4000) => (s.length > n ? s.slice(s.length - n) : s);

/** Both streams of a command as one text: the normal output, then the errors on a new line. */
const together = ({ stdout, stderr }: { stdout: string; stderr: string }) =>
  stdout + (stderr ? (stdout && !stdout.endsWith('\n') ? '\n' : '') + stderr : '');

/** Says what HEAD is now when it is not `expected`, or null when it still is. */
async function movedCommit(cwd: string, expected: string): Promise<string | null> {
  const r = await exec('git', ['rev-parse', 'HEAD'], { cwd, timeoutMs: 30_000 });
  const now = r.code === 0 ? r.stdout.trim() : '';
  if (now === expected) return null;
  return now ? `now ${now.slice(0, 12)}, was ${expected.slice(0, 12)}` : 'it can no longer be read';
}

/** Why a command that could not run did not. None when the job was stopped: that says nothing about the computer. */
function causeOf(r: ExecResult, stopped: boolean | undefined): NotRunCause | undefined {
  if (stopped) return undefined;
  if (r.timedOut) return 'too_long';
  if (r.error) return 'no_start';
  if (r.signal === 'SIGKILL' || r.code === 137) return 'memory';
  if (r.signal === 'SIGTERM' || r.code === 143) return 'shutdown';
  return undefined;
}

/**
 * Why an install before a job did not work: the machine has no sandbox to run it in, or else the packages themselves.
 * `sandbox` is asked for the folder the install ran in; nothing is started.
 */
export async function installCause(sandbox: CheckSandbox, cwd: string): Promise<NotRunCause> {
  try { await sandbox(cwd); } catch (e) { if (e instanceof SandboxError) return 'no_sandbox'; }
  return 'packages';
}

/** Runs the checks in order and stops at the first one that fails or cannot run. */
export async function runChecks(checks: CheckSpec[], o: RunChecksOptions): Promise<ChecksOutcome> {
  const clock = o.clock ?? Date.now;
  const runs: CheckRun[] = [];
  const cache = o.cacheDir ? openPassCache(o.cacheDir, clock) : null;
  if (checks.length === 0) return { result: { outcome: 'could_not_run', detail: 'There are no checks to run.' }, runs };
  let sandbox: Awaited<ReturnType<CheckSandbox>>;
  try { sandbox = await o.sandbox(o.cwd); } catch (e) {
    // Nothing ran, so this says nothing about the change. A SandboxError's message holds both of its wordings.
    const detail = redact(hideInAddresses((e as Error).message), o.hide ?? []).slice(0, 4000);
    o.log?.(`${detail}\n`);
    return { result: { outcome: 'could_not_run', detail, ...(e instanceof SandboxError ? { cause: 'no_sandbox' as const } : {}) }, runs };
  }
  if (sandbox.status) o.log?.(`${o.label ?? 'checks'}: ${sandbox.status.code}: ${sandbox.status.tech}\n`);
  if (sandbox.note) o.log?.(`${o.label ?? 'checks'}: ${sandbox.note}\n`);
  // The last command's process, kept so that the sandbox can be asked whether the command in it started.
  let child: ChildProcess | undefined;
  const spawn: Spawner = (command, args, options) => {
    const asking: StartReportOptions = { ...options, reportStart: true };
    return (child = sandbox.spawn(command, args, asking));
  };
  for (const spec of checks) {
    const expect = parseExpect(spec.expect);
    const base = { layer: o.layer ?? 'own', cmd: spec.cmd, tree_sha: o.treeSha ?? null, cached: false, flaky: false, queued_ms: null } as const;
    if (!expect) {
      runs.push({ report: { ...base, exit: null, ok: false, duration_ms: 0 }, output: '' });
      return { result: { outcome: 'could_not_run', detail: `The check "${spec.cmd}" expects "${spec.expect}", which is not understood (use exit0 or contains:<text>).` }, runs };
    }
    o.log?.(`$ ${spec.cmd}\n`);
    // Looked at before every command: an earlier one may have changed the files.
    const key = cache && o.treeSha && (await isCleanTree(o.cwd, o.treeSha)) ? { tree: o.treeSha, cmd: spec.cmd, expect: spec.expect } : null;
    const kept = key && o.layer !== 'full' && !o.signal?.aborted ? cache!.find(key) : null;
    if (kept) {
      const output = 'passed before on this tree, not run again\n';
      o.log?.(output);
      runs.push({ report: { ...base, exit: kept.exit, ok: true, cached: true, duration_ms: 0 }, output });
      continue;
    }
    const started = clock();
    let r: ExecResult, output: string, couldNotRun: boolean, ok: boolean, notStarted: SandboxError | null, tries = 0;
    do {
      if (tries > 0) o.log?.(`failed; run again (${tries} of ${RERUNS})\n`);
      child = undefined;
      r = await exec('sh', ['-c', spec.cmd], { cwd: o.cwd, env: checkEnv(), spawn, timeoutMs: o.timeoutS * 1000, signal: o.signal, hide: o.hide });
      const printed = r.hidden ?? r;
      // Each stream whole, before any cut and before the sandbox reads it: after a cut an address may not be recognised.
      const shown = { stdout: hideInAddresses(printed.stdout), stderr: hideInAddresses(printed.stderr) };
      output = together(shown);
      o.log?.(tail(output, 20000) + (output.endsWith('\n') || !output ? '' : '\n'));
      // A fast command can finish before the stop reaches it, so the stop itself is looked at too.
      couldNotRun = Boolean(r.error || r.timedOut || r.signal || o.signal?.aborted);
      // 137 and 143 say more on their own (the system stopped it), so they keep their wording below.
      notStarted = !couldNotRun && child && r.code !== 137 && r.code !== 143 ? sandboxStartFailure(child, r.code, shown.stderr) : null;
      couldNotRun ||= notStarted !== null;
      ok = !couldNotRun && (expect.kind === 'exit0' ? r.code === 0 : together(r).includes(expect.text));
      tries++;
      // Only now: a contains: check that found its text passed, whatever number the command ended with.
      couldNotRun ||= !ok && (r.code === 137 || r.code === 143);
      // A command that moved the commit is not run again: its second run would hide what the first one said.
      if (!ok && o.expectedCommit && !o.signal?.aborted && (await movedCommit(o.cwd, o.expectedCommit))) break;
    } while (!ok && !couldNotRun && o.rerun && tries <= RERUNS);
    const duration = Math.max(0, clock() - started);
    // A check may only judge the change. A command that moved the commit fails, whatever else happened to it, unless the job was stopped.
    const moved = o.expectedCommit && !o.signal?.aborted ? await movedCommit(o.cwd, o.expectedCommit) : null;
    if (moved) {
      const output_tail = tail(`This command moved the commit (${moved}). A check may only judge the change, so it must not commit, reset or switch commits. The command's own output follows.\n${output}`);
      runs.push({ report: { ...base, exit: r.code, ok: false, duration_ms: duration }, output });
      return { result: { outcome: 'failed', failed: { cmd: spec.cmd, exit: null, output_tail } }, runs };
    }
    runs.push({ report: { ...base, exit: r.code, ok, flaky: ok && tries > 1, duration_ms: duration }, output });
    if (notStarted) {
      o.log?.(`${notStarted.message}\n`);
      return { result: { outcome: 'could_not_run', detail: notStarted.message.slice(0, 4000), cause: 'no_start' }, runs };
    }
    if (couldNotRun) {
      const why = r.timedOut ? `"${spec.cmd}" ran longer than ${o.timeoutS} seconds and was stopped` : r.error ? `"${spec.cmd}" could not start: ${r.error}` : r.signal ? `"${spec.cmd}" was stopped by a signal (${r.signal})` : o.signal?.aborted ? `"${spec.cmd}" was stopped because the job was stopped` : r.code === 137 ? `"${spec.cmd}" was stopped by the system (exit 137); the computer may have run out of memory.` : `"${spec.cmd}" was asked to stop by the system (exit 143), as happens when the computer shuts down.`;
      const cause = causeOf(r, o.signal?.aborted);
      return { result: { outcome: 'could_not_run', detail: why, ...(cause ? { cause } : {}) }, runs };
    }
    if (!ok) return { result: { outcome: 'failed', failed: { cmd: spec.cmd, exit: r.code, output_tail: tail(output) } }, runs };
    // A command that changed the files did not pass on this tree alone.
    if (key && (await isCleanTree(o.cwd, key.tree))) cache!.remember(key, { exit: r.code });
  }
  return { result: { outcome: 'passed' }, runs };
}
