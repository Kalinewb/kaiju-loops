// Runs the commands that say a task is done. Each check is `{cmd, expect}`: `exit0` passes when the command exits 0;
// `contains:<text>` passes when what the command printed (output and errors together) holds that text, whatever its exit.
// "Could not run" is not "failed": a command that cannot start, or that runs past its time, says nothing about the change.
import type { CheckRunReport, CheckSpec, ChecksResult } from '../shared/runner-api.ts';
import { parseExpect } from '../shared/runner-api.ts';
import { exec } from './process.ts';

export interface CheckRun { report: CheckRunReport; output: string }
export interface ChecksOutcome {
  result: ChecksResult;
  runs: CheckRun[];
}

export interface RunChecksOptions {
  cwd: string;
  /** The longest one command may run. */
  timeoutS: number;
  treeSha?: string | null;
  layer?: CheckRunReport['layer'];
  signal?: AbortSignal;
  /** Lets a test run with a fixed clock. */
  clock?: () => number;
  /** Told each line of what ran, for the job log. */
  log?: (text: string) => void;
}

const tail = (s: string, n = 4000) => (s.length > n ? s.slice(s.length - n) : s);

/** Runs the checks in order and stops at the first one that fails or cannot run. */
export async function runChecks(checks: CheckSpec[], o: RunChecksOptions): Promise<ChecksOutcome> {
  const clock = o.clock ?? Date.now;
  const runs: CheckRun[] = [];
  if (checks.length === 0) return { result: { outcome: 'could_not_run', detail: 'There are no checks to run.' }, runs };
  for (const spec of checks) {
    const expect = parseExpect(spec.expect);
    const base = { layer: o.layer ?? 'own', cmd: spec.cmd, tree_sha: o.treeSha ?? null, cached: false, flaky: false, queued_ms: null } as const;
    if (!expect) {
      runs.push({ report: { ...base, exit: null, ok: false, duration_ms: 0 }, output: '' });
      return { result: { outcome: 'could_not_run', detail: `The check "${spec.cmd}" expects "${spec.expect}", which is not understood (use exit0 or contains:<text>).` }, runs };
    }
    o.log?.(`$ ${spec.cmd}\n`);
    const started = clock();
    const r = await exec('sh', ['-c', spec.cmd], { cwd: o.cwd, timeoutMs: o.timeoutS * 1000, signal: o.signal });
    const duration = Math.max(0, clock() - started);
    const output = r.stdout + (r.stderr ? (r.stdout && !r.stdout.endsWith('\n') ? '\n' : '') + r.stderr : '');
    o.log?.(tail(output, 20000) + (output.endsWith('\n') || !output ? '' : '\n'));
    if (r.error || r.timedOut || r.signal) {
      const why = r.timedOut ? `"${spec.cmd}" ran longer than ${o.timeoutS} seconds and was stopped` : r.error ? `"${spec.cmd}" could not start: ${r.error}` : `"${spec.cmd}" was stopped by a signal (${r.signal})`;
      runs.push({ report: { ...base, exit: r.code, ok: false, duration_ms: duration }, output });
      return { result: { outcome: 'could_not_run', detail: why }, runs };
    }
    const ok = expect.kind === 'exit0' ? r.code === 0 : output.includes(expect.text);
    runs.push({ report: { ...base, exit: r.code, ok, duration_ms: duration }, output });
    if (!ok) return { result: { outcome: 'failed', failed: { cmd: spec.cmd, exit: r.code, output_tail: tail(output) } }, runs };
  }
  return { result: { outcome: 'passed' }, runs };
}
