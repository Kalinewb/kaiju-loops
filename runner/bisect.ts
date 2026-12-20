// A red main line in a Maintained project: find the merged task that broke it and take that change back out in one
// commit. Ported from the loop scripts' `nightly.sh` (bisect_revert). The rules that keep it from blaming the wrong
// work:
//   - The main line between the last green and the red commit must be exactly the recorded moves; anything else was
//     done by hand, and then nothing is bisected.
//   - A failure counts only when it fails again on a second run. Fail then pass is flaky and blames nothing, and so
//     does a suite that could not run.
//   - The last green commit must still pass; when it does not, the cause is outside the code.
//   - Several suspects, or a revert that conflicts with later work, are reported. Nothing is guessed, and the push is
//     never forced.
// The suite is the caller's (it runs repository code, so the caller decides how); this file only picks the commit it
// runs on. Reopening the task and telling people is the caller's too.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChecksResult } from '../shared/runner-api.ts';
import { git } from './git.ts';
import { serial } from './process.ts';

/** One move of the main line. A move that no task made (a release, an earlier revert) has no task id. */
export interface MergedTask {
  taskId: string | null;
  /** The main line just before the move, and just after it. Tasks that landed in one move share both. */
  from: string;
  sha: string;
}

export interface BisectInput {
  /** The project's clone, with its remote as `origin`. */
  repo: string;
  mainBranch: string;
  /** The last commit of the main line whose whole suite passed; null when there is none. */
  green: string | null;
  /** The commit whose suite failed. */
  red: string;
  /** Every move of the main line after `green` up to `red`, oldest first. */
  merged: MergedTask[];
  /** Runs what failed (not the whole suite, when the caller can narrow it) on the files in `dir`. */
  suite: (dir: string) => Promise<ChecksResult>;
  /** Where the temporary copy of the project is made. */
  workDir?: string;
  log?: (text: string) => void;
}

export type BisectCode =
  | 'no_green' | 'moved_by_hand' | 'flaky' | 'could_not_run' | 'outside_code' | 'several_suspects' | 'not_a_task'
  | 'culprit_found' | 'reverted' | 'revert_conflict' | 'already_gone' | 'main_rewritten' | 'push_failed' | 'error';

export interface BisectOutcome { code: BisectCode; tech: string; plain: string }

export interface BisectResult {
  /** The task whose change broke the main line, when exactly one is known to have. */
  culprit: string | null;
  /** The commit on the main line that took it back out. */
  revertSha: string | null;
  /** The tasks still in question when no single one can be named. */
  suspects: string[];
  /** What happened, in order; the last one says how it ended. */
  outcomes: BisectOutcome[];
  /** What the suite reported on the broken main line, for the task's next attempt. */
  failed?: ChecksResult['failed'];
}

const PLAIN: Record<BisectCode, string> = {
  no_green: 'There is no earlier point where all tests passed, so the change that broke them cannot be found automatically. Nothing was taken back out.',
  moved_by_hand: 'The main line was changed outside the team since the tests last passed, so the change that broke them cannot be found safely. Nothing was taken back out.',
  flaky: 'The tests failed and then passed on the same work, so they are not reliable. No task is blamed and nothing was taken back out.',
  could_not_run: 'The tests could not be run, so no task is blamed and nothing was taken back out.',
  outside_code: 'The tests now fail even on work that passed before, so the cause is outside the project\'s code, such as a tool or the computer. Nothing was taken back out.',
  several_suspects: 'More than one task could have broken the tests, so none was taken back out by guesswork.',
  not_a_task: 'The tests broke with a change to the main line that no task made. Nothing was taken back out.',
  culprit_found: 'Found the task whose change broke the tests.',
  reverted: 'The change that broke the tests was taken back out of the main line. Its task needs to be done again.',
  revert_conflict: 'The change that broke the tests could not be taken back out cleanly, because later work builds on it. The main line was left as it is and needs a repair.',
  already_gone: 'The change that broke the tests is no longer on the main line, so there was nothing to take back out.',
  main_rewritten: 'The main line was rewritten while the tests were being checked, so nothing was taken back out.',
  push_failed: 'The change that broke the tests could not be taken back out, because the main line did not accept the update. It is still there.',
  error: 'Something on the computer went wrong while looking for the change that broke the tests. Nothing was taken back out.',
};

const PUSH_TRIES = 3;
const short = (sha: string) => sha.slice(0, 7);
const outcome = (code: BisectCode, tech: string): BisectOutcome => ({ code, tech: tech.slice(0, 1000), plain: PLAIN[code] });
const tasksOf = (steps: Step[]) => steps.flatMap((s) => s.tasks);

interface Step { from: string; sha: string; tasks: string[] }
type Verdict = { is: 'passed' | 'flaky' } | { is: 'failed'; failed: ChecksResult['failed'] } | { is: 'could_not_run'; detail: string };

/** The recorded moves as an unbroken chain from `green` to `red`, or null when the main line moved some other way. */
async function chain(repo: string, green: string, red: string, merged: MergedTask[]): Promise<Step[] | null> {
  const full = async (rev: string) => (await git(repo, ['rev-parse', '--verify', `${rev}^{commit}`])).out;
  const steps: Step[] = [];
  let at = await full(green);
  for (const m of merged) {
    const from = await full(m.from), sha = await full(m.sha), last = steps.at(-1);
    const tasks = m.taskId === null ? [] : [m.taskId];
    if (last && last.from === from && last.sha === sha) { last.tasks.push(...tasks); continue; }
    if (from !== at || sha === from || !(await contains(repo, sha, from))) return null;
    steps.push({ from, sha, tasks });
    at = sha;
  }
  return at === await full(red) ? steps : null;
}

/** Whether `tip` has `commit` in its history. */
async function contains(repo: string, tip: string, commit: string): Promise<boolean> {
  return (await git(repo, ['merge-base', '--is-ancestor', commit, tip], { allowFail: true })).code === 0;
}

async function checkout(dir: string, sha: string) {
  await git(dir, ['checkout', '-q', '-f', '--detach', sha]);
  await git(dir, ['clean', '-qfd']);
}

/** Runs the suite on a commit; a failure is run once more before it counts. */
async function judge(dir: string, sha: string, input: BisectInput): Promise<Verdict> {
  let failed: ChecksResult['failed'];
  for (let n = 0; n < 2; n++) {
    await checkout(dir, sha);
    const r = await input.suite(dir).catch((e: Error): ChecksResult => ({ outcome: 'could_not_run', detail: e.message }));
    input.log?.(`${short(sha)}: ${r.outcome}\n`);
    // Only a real failure may blame someone: any other answer means the suite did not judge the work.
    if (r.outcome !== 'passed' && r.outcome !== 'failed') return { is: 'could_not_run', detail: r.detail ?? 'no reason given' };
    if (r.outcome === 'passed') return { is: n === 0 ? 'passed' : 'flaky' };
    failed = r.failed;
  }
  return { is: 'failed', failed };
}

export async function bisectAndRevert(input: BisectInput): Promise<BisectResult> {
  const { repo, mainBranch, green, red } = input;
  const result: BisectResult = { culprit: null, revertSha: null, suspects: [], outcomes: [] };
  const end = (code: BisectCode, tech: string) => {
    input.log?.(`${tech}\n`);
    result.outcomes.push(outcome(code, tech));
    return result;
  };
  if (!green) return end('no_green', 'no green commit on record: nothing to bisect');

  let root: string | undefined;
  try {
    await serial(repo, () => git(repo, ['fetch', 'origin', `+refs/heads/${mainBranch}:refs/remotes/origin/${mainBranch}`]));
    const steps = await chain(repo, green, red, input.merged);
    if (!steps) return end('moved_by_hand', `${mainBranch} from ${short(green)} to ${short(red)} is not the run of recorded merges: not bisecting`);

    root = mkdtempSync(join(input.workDir ?? tmpdir(), 'vibmngr-bisect-'));
    const dir = join(root, 'tree');
    await serial(repo, () => git(repo, ['worktree', 'add', '-q', '--detach', dir, red]));

    const onRed = await judge(dir, red, input);
    if (onRed.is === 'could_not_run') return end('could_not_run', `the suite could not run on ${short(red)}: ${onRed.detail}`);
    if (onRed.is !== 'failed') return end('flaky', `the failure on ${short(red)} passed when run again: flaky, not bisecting`);
    result.failed = onRed.failed;

    const onGreen = await judge(dir, green, input);
    if (onGreen.is === 'could_not_run') return end('could_not_run', `the suite could not run on ${short(green)}: ${onGreen.detail}`);
    if (onGreen.is === 'flaky') return end('flaky', `the suite failed and then passed on the green commit ${short(green)}: flaky, not bisecting`);
    if (onGreen.is === 'failed') return end('outside_code', `the suite fails on ${short(green)} too, which was green before: the cause is outside the code`);

    // steps[lo] passes (-1 is the green commit), steps[hi] fails.
    let lo = -1, hi = steps.length - 1;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const v = await judge(dir, steps[mid]!.sha, input);
      if (v.is === 'could_not_run') {
        result.suspects = tasksOf(steps.slice(lo + 1, hi + 1));
        return end('could_not_run', `the suite could not run on ${short(steps[mid]!.sha)}: ${v.detail}; still in question: ${result.suspects.join(', ') || 'no task'}`);
      }
      if (v.is === 'flaky') return end('flaky', `the suite failed and then passed on ${short(steps[mid]!.sha)}: flaky, not bisecting`);
      if (v.is === 'passed') lo = mid; else hi = mid;
    }

    const step = steps[hi];
    // No step: red is the green commit itself, which just both failed and passed.
    if (!step) return end('flaky', `the suite both fails and passes on ${short(green)}: flaky, not bisecting`);
    if (step.tasks.length === 0) return end('not_a_task', `${short(step.sha)} broke the suite and no task made it`);
    if (step.tasks.length > 1) {
      result.suspects = step.tasks;
      return end('several_suspects', `${step.tasks.join(', ')} landed together in ${short(step.sha)}: not guessing which broke the suite`);
    }
    const task = step.tasks[0]!;
    result.culprit = task;
    end('culprit_found', `${task} (${short(step.sha)}) broke the suite, ${steps.length} moves since ${short(green)}`);
    return await serial(repo, () => revert(dir, step, task, input, result, end));
  } catch (e) {
    return end('error', `bisect failed: ${(e as Error).message}`);
  } finally {
    if (root) {
      const gone = root;
      // A copy that cannot be removed must not hide what was already done to the main line.
      await serial(repo, async () => {
        rmSync(gone, { recursive: true, force: true });
        await git(repo, ['worktree', 'prune']);
      }).catch((e: Error) => input.log?.(`could not remove ${gone}: ${e.message}\n`));
    }
  }
}

/** Takes the step's change out of the main line as it is now. The caller holds the repository's turn. */
async function revert(dir: string, step: Step, task: string, input: BisectInput, result: BisectResult, end: (code: BisectCode, tech: string) => BisectResult): Promise<BisectResult> {
  const { repo, mainBranch, red } = input;
  const remoteMain = `refs/remotes/origin/${mainBranch}`;
  // The step's whole change as one commit, so a task of several commits (or with a merge inside) comes out in one.
  const whole = (await git(repo, ['commit-tree', `${step.sha}^{tree}`, '-p', step.from, '-m', `the change of ${task}`])).out;
  const broke = result.failed ? `\`${result.failed.cmd}\` fails with it.\n` : '';
  const message = `Revert ${task}: it broke the tests on ${mainBranch}\n\n${broke}Found by bisecting the merges since ${short(input.green!)}.\n\nTask: ${task}`;
  let refused = '';
  for (let tries = 0; tries < PUSH_TRIES; tries++) {
    await git(repo, ['fetch', 'origin', `+refs/heads/${mainBranch}:${remoteMain}`]);
    const tip = (await git(repo, ['rev-parse', remoteMain])).out;
    if (!(await contains(repo, tip, red))) return end('main_rewritten', `${mainBranch} (${short(tip)}) no longer contains ${short(red)}: not reverting`);
    await checkout(dir, tip);
    const r = await git(dir, ['revert', '--no-commit', whole], { allowFail: true });
    if (r.code !== 0) {
      const files = (await git(dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).out.split('\n').filter(Boolean);
      return end('revert_conflict', `reverting ${task} on ${short(tip)} conflicts in ${files.join(', ') || r.err.trim()}`);
    }
    if ((await git(dir, ['diff', '--cached', '--quiet'], { allowFail: true })).code === 0) return end('already_gone', `${short(tip)} no longer holds the change of ${task}: nothing to revert`);
    await git(dir, ['commit', '-q', '-m', message]);
    const sha = (await git(dir, ['rev-parse', 'HEAD'])).out;
    const pushed = await git(dir, ['push', 'origin', `HEAD:refs/heads/${mainBranch}`], { allowFail: true });
    if (pushed.code === 0) {
      await git(repo, ['update-ref', remoteMain, sha]);
      result.revertSha = sha;
      return end('reverted', `reverted ${task} on ${mainBranch} in ${short(sha)}`);
    }
    refused = pushed.err.trim();
  }
  return end('push_failed', `the push of the revert of ${task} to ${mainBranch} was refused ${PUSH_TRIES} times: ${refused}`);
}
