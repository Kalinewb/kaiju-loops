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
//   - A push can arrive and still end with an error. A revert of this task that is already on the main line counts as
//     done, whichever try or job made it, also when later work changed the same lines. A revert that a later commit
//     reverted does not count, unless that commit was itself reverted.
//   - After a push was tried, a main line that cannot be looked at ends the job as not known: the change may be out.
//   - An accepted push is done. A later step that fails after a push was tried is an error only after one more look.
//   - A stop pushes nothing more, but after a push was tried the main line is looked at once: what arrived is reported,
//     and a main line that cannot be looked at ends the job as not known.
//   - A later job may only look for that revert (lookForRevert): it runs no suite and pushes nothing.
// The technical texts quote git and the suite: the passwords and keys in addresses, then the texts to hide, are hidden in
// them before they are cut or logged.
// The suite is the caller's (it runs repository code, so the caller decides how); this file only picks the commit it
// runs on. Reopening the task and telling people is the caller's too.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChecksResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { hideInAddresses } from './console.ts';
import { cleanWorktree, git, gitList, openFolders, removeOpening, shownPath } from './git.ts';
import { redact } from './hide-secrets.ts';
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
  /** Texts to hide, such as keys, in the steps and in what is logged. */
  hide?: readonly string[];
  /** A stop: once aborted no suite run starts and nothing is pushed. */
  signal?: AbortSignal;
}

export type BisectCode =
  | 'no_green' | 'moved_by_hand' | 'flaky' | 'could_not_run' | 'outside_code' | 'several_suspects' | 'not_a_task'
  | 'culprit_found' | 'reverted' | 'revert_conflict' | 'already_gone' | 'main_rewritten' | 'push_failed' | 'revert_unknown' | 'error';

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

const PUSH_TRIES = 3;
const short = (sha: string) => sha.slice(0, 7);
/** The subject of the commit that takes a task's change out; revertOnMain finds that commit by it. */
const revertSubject = (task: string, mainBranch: string) => `Revert ${task}: it broke the tests on ${mainBranch}`;
const outcome = (code: BisectCode, detail: string): BisectOutcome => {
  const w = words(code, { detail });
  return { code, tech: w.tech.slice(0, 1000), plain: w.plain };
};
const hidden = (text: string, hide: readonly string[] | undefined) => redact(hideInAddresses(text), hide ?? []);
const STOPPED = 'the job was stopped and nothing was taken out';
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

/**
 * git cannot replace a file in a folder the suite left read-only, so only when the checkout failed the folders are opened
 * (openFolders) and it is tried once more. A second failure is thrown.
 */
async function checkout(dir: string, sha: string) {
  const move = () => git(dir, ['checkout', '-q', '-f', '--detach', sha]);
  await move().catch(() => { openFolders(dir); return move(); });
  await cleanWorktree(dir, '-qfd');
}

/** Runs the suite on a commit; a failure is run once more before it counts. */
async function judge(dir: string, sha: string, input: BisectInput): Promise<Verdict> {
  let failed: ChecksResult['failed'];
  for (let n = 0; n < 2; n++) {
    if (input.signal?.aborted) return { is: 'could_not_run', detail: STOPPED };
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
  const end = (code: BisectCode, detail: string) => {
    const tech = hidden(detail, input.hide);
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
        removeOpening(gone);
        await git(repo, ['worktree', 'prune']);
      }).catch((e: Error) => input.log?.(hidden(`could not remove ${gone}: ${e.message}\n`, input.hide)));
    }
  }
}

/**
 * The newest commit after `red` up to `tip` that is this product's own revert of the task, or null. One that a later
 * commit says it reverts (git's own line for that) does not count. A commit that is itself reverted reverts nothing.
 */
async function revertOnMain(repo: string, red: string, tip: string, subject: string, task: string): Promise<string | null> {
  // One entry per commit: its id, its parents, its subject, then its message body. Newest first.
  const log = await gitList(repo, ['log', '-z', '--topo-order', '--no-show-signature', '--format=%H%n%P%n%s%n%b', `${red}..${tip}`]);
  const undone = new Set<string>();
  // Newest first, so whether a commit is undone is known before its own lines are read.
  for (const entry of log) {
    const [sha, parents, title, ...body] = entry.split('\n');
    if (undone.has(sha!)) continue;
    if (parents && !parents.includes(' ') && title === subject && body.includes(`Task: ${task}`)) return sha!;
    for (const line of body) {
      const reverted = /^This reverts commit ([0-9a-f]{40,64})\b/.exec(line);
      if (reverted) undone.add(reverted[1]!);
    }
  }
  return null;
}

export interface LookInput {
  /** Makes sure of the project's clone and gives its folder; that it cannot is an answer too. */
  clone: () => Promise<string>;
  mainBranch: string;
  /** The commit whose suite failed. */
  red: string;
  /** The task whose change was found to have broken it. */
  task: string;
  log?: (text: string) => void;
  /** As in BisectInput. */
  hide?: readonly string[];
  signal?: AbortSignal;
}

/**
 * Looks whether the revert of a task, pushed by an earlier job that could not see whether it arrived, is on the main line.
 * It runs no suite and pushes nothing. 'push_failed' says it is not there, so the change still is; 'revert_unknown' that the
 * main line could not be looked at. Null after a stop that came before anything was seen.
 */
export async function lookForRevert(input: LookInput): Promise<BisectResult | null> {
  const { mainBranch, red, task } = input;
  const result: BisectResult = { culprit: task, revertSha: null, suspects: [], outcomes: [] };
  const end = (code: BisectCode, detail: string) => {
    const tech = hidden(detail, input.hide);
    input.log?.(`${tech}\n`);
    result.outcomes.push(outcome(code, tech));
    return result;
  };
  const found = () => end('culprit_found', `${task} was found to have broken the suite at ${short(red)}: looking for its revert on ${mainBranch}`);
  try {
    const repo = await input.clone();
    if (input.signal?.aborted) return null;
    return await serial(repo, async () => {
      const remoteMain = `refs/remotes/origin/${mainBranch}`;
      await git(repo, ['fetch', 'origin', `+refs/heads/${mainBranch}:${remoteMain}`]);
      const tip = (await git(repo, ['rev-parse', remoteMain])).out;
      if (!(await contains(repo, tip, red))) return end('main_rewritten', `${mainBranch} (${short(tip)}) no longer contains ${short(red)}`);
      const ours = await revertOnMain(repo, red, tip, revertSubject(task, mainBranch), task);
      found();
      if (!ours) return end('push_failed', `the revert of ${task} is not on ${mainBranch} (${short(tip)}): its change is still there`);
      result.revertSha = ours;
      return end('reverted', `reverted ${task} on ${mainBranch} in ${short(ours)}: the push had arrived`);
    });
  } catch (e) {
    if (input.signal?.aborted) return null;
    found();
    return end('revert_unknown', `the revert of ${task} may or may not be on ${mainBranch}, which could not be looked at: ${(e as Error).message}`);
  }
}

/** Takes the step's change out of the main line as it is now. The caller holds the repository's turn. */
async function revert(dir: string, step: Step, task: string, input: BisectInput, result: BisectResult, end: (code: BisectCode, tech: string) => BisectResult): Promise<BisectResult> {
  const { repo, mainBranch, red } = input;
  const remoteMain = `refs/remotes/origin/${mainBranch}`;
  const fetch = ['fetch', 'origin', `+refs/heads/${mainBranch}:${remoteMain}`];
  const reverted = (sha: string, how = '') => {
    result.revertSha = sha;
    return end('reverted', `reverted ${task} on ${mainBranch} in ${short(sha)}${how}`);
  };
  /** Every revert this job tried to push: any of them may have arrived although its answer was lost. */
  const sent: string[] = [];
  /** The answer when one of those is on the main line as it was last fetched, else null. */
  const arrived = async () => {
    for (const sha of sent) {
      if (await contains(repo, remoteMain, sha)) return reverted(sha, ': it arrived, although the push reported a failure');
    }
    return null;
  };
  /**
   * Fetches the main line; null when that worked. When it fails after a push was tried, nobody knows whether the change
   * is out, so the job ends saying that. Before any push the error is thrown on.
   */
  const unseen = async (when = 'after a push') => {
    try {
      await git(repo, fetch);
      return null;
    } catch (e) {
      if (sent.length === 0) throw e;
      return end('revert_unknown', `the revert of ${task} may or may not be on ${mainBranch}, which could not be looked at ${when}: ${(e as Error).message}`);
    }
  };
  /** The answer after a stop, or null when there is none. It pushes nothing. */
  const stopped = async () => {
    if (!input.signal?.aborted) return null;
    // Only a fresh look can show that a push arrived; when it fails, the record of the main line is from before the push.
    if (sent.length > 0) {
      const lost = await unseen('after the job was stopped following a push');
      if (lost) return lost;
      const done = await arrived();
      if (done) return done;
    }
    return end('could_not_run', `${STOPPED}: ${task} was found to have broken the suite and its change is still in ${mainBranch}`);
  };
  const early = await stopped();
  if (early) return early;
  // The step's whole change as one commit, so a task of several commits (or with a merge inside) comes out in one.
  const whole = (await git(repo, ['commit-tree', `${step.sha}^{tree}`, '-p', step.from, '-m', `the change of ${task}`])).out;
  const subject = revertSubject(task, mainBranch);
  const broke = result.failed ? `\`${result.failed.cmd}\` fails with it.\n` : '';
  const message = `${subject}\n\n${broke}Found by bisecting the merges since ${short(input.green!)}.\n\nTask: ${task}`;
  let refused = '';
  try {
    for (let tries = 0; tries < PUSH_TRIES; tries++) {
      const halt = await stopped();
      if (halt) return halt;
      const lost = await unseen();
      if (lost) return lost;
      const tip = (await git(repo, ['rev-parse', remoteMain])).out;
      if (!(await contains(repo, tip, red))) return end('main_rewritten', `${mainBranch} (${short(tip)}) no longer contains ${short(red)}: not reverting`);
      await checkout(dir, tip);
      const takeOut = () => git(dir, ['revert', '--no-commit', whole], { allowFail: true });
      let r = await takeOut();
      // The checkout works, and opens nothing, when no file in a read-only folder differs; the revert is then what cannot
      // replace one. A real conflict fails the second time too.
      if (r.code !== 0) {
        openFolders(dir);
        await checkout(dir, tip);
        r = await takeOut();
      }
      // An earlier push of ours whose answer was lost: the task is still to be told. Later work on the same lines makes a
      // second revert clash.
      const alreadyOurs = async () => {
        const ours = await revertOnMain(repo, red, tip, subject, task);
        return ours ? reverted(ours, ': it was already on the main line') : null;
      };
      if (r.code !== 0) {
        const done = await alreadyOurs();
        if (done) return done;
        const files = await gitList(dir, ['diff', '--ignore-submodules=dirty', '--name-only', '--diff-filter=U', '-z']).catch(() => []);
        return end('revert_conflict', `reverting ${task} on ${short(tip)} conflicts in ${files.map(shownPath).join(', ') || r.err.trim()}`);
      }
      if ((await git(dir, ['diff', '--cached', '--quiet'], { allowFail: true })).code === 0) {
        const done = await alreadyOurs();
        if (done) return done;
        return end('already_gone', `${short(tip)} no longer holds the change of ${task}: nothing to revert`);
      }
      await git(dir, ['commit', '-q', '-m', message]);
      const sha = (await git(dir, ['rev-parse', 'HEAD'])).out;
      const last = await stopped();
      if (last) return last;
      const pushed = await git(dir, ['push', 'origin', `HEAD:refs/heads/${mainBranch}`], { allowFail: true });
      if (pushed.code === 0) {
        // The change is out, whether or not the clone can write its own record of the main line.
        await git(repo, ['update-ref', remoteMain, sha])
          .catch((e: Error) => input.log?.(hidden(`could not record ${short(sha)} as ${remoteMain}: ${e.message}\n`, input.hide)));
        return reverted(sha);
      }
      refused = pushed.err.trim();
      sent.push(sha);
    }
    // The last push too may have arrived.
    const lost = await unseen();
    if (lost) return lost;
    const done = await arrived();
    if (done) return done;
    return end('push_failed', `the push of the revert of ${task} to ${mainBranch} was refused ${PUSH_TRIES} times: ${refused}`);
  } catch (e) {
    // Before any push nothing of ours can have arrived.
    if (sent.length === 0) throw e;
    const first = (e as Error).message;
    input.log?.(hidden(`failed after a push: ${first}\n`, input.hide));
    // Whatever failed, a push may have arrived, so the main line says what to report. Nothing is pushed again.
    const lost = await unseen(`after a push and then this error (${first})`);
    if (lost) return lost;
    const done = await arrived();
    if (done) return done;
    throw e;
  }
}
