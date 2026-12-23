// Puts a finished attempt on the main line: fast-forward when the main line has not moved, rebase when it has, then push.
// Only the commit that was built is merged: files that are at another commit when the merge starts push nothing.
// When the main line changed files near the attempt's (the same file or folder), the task's checks run again on the
// rebased commit first, so two changes that each pass alone cannot break the main line together. They run as the
// ordinary tests do: under the project's time limit, and a command that failed is run again up to twice.
// Merges to a project's main line happen only on the project's one machine, one at a time per repository (serial()),
// which is why no lock across machines is needed. Nothing is forced. Only files that clash are reported as a conflict: any
// other failure of git, in a rebase or a push, is an error that carries git's own reason.
import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import type { CheckSpec, ChecksResult, MergePayload, MergeResult } from '../shared/runner-api.ts';
import { runChecks } from './checks.ts';
import type { CheckSandbox } from './checks.ts';
import { installPackages } from './install.ts';
import { RunnerHome, branchFor, cleanWorktree, ensureClone, mergeMarkRef, ensureWorktree, git, gitEnv, gitList, removeAttempt, removeKilledLocks, shownPath } from './git.ts';
import { serial } from './process.ts';
import { checkSandbox } from './run-sandbox.ts';

const PUSH_TRIES = 3;
/** For a job that a server queued without the project's limit. */
const CHECK_TIMEOUT_S = 600;
const RERUNS = 2;
/** The longest detail a merge answers with. */
const DETAIL_MAX = 4000;

/** Git's own reason for a failed command: the end of its error output, or of its normal output when that is empty. */
function reasonOf(r: { out: string; err: string; code: number | null }): string {
  const said = (r.err.trim() || r.out).slice(-DETAIL_MAX);
  // No exit code: git was stopped, by the time limit for example, so what it wrote need not say why.
  if (r.code === null) return `${said}\ngit was stopped before it finished`.trim();
  return said || `exit ${r.code}`;
}

/** `lead` and then git's reason, of which a long one keeps its end: git says last what stopped it. */
const withReason = (lead: string, reason: string) => lead + reason.slice(-(DETAIL_MAX - lead.length));

/** Every path changed between two commits, as it is named. A move counts for the folder it left and the one it reached. */
async function pathsChanged(repo: string, from: string, to: string): Promise<string[]> {
  // Not git(): that keeps only the end of a long answer, which would hide files.
  const { stdout } = await promisify(execFile)('git', ['diff', '--no-renames', '--name-only', '-z', from, to], { cwd: repo, env: { ...process.env, ...gitEnv() }, maxBuffer: 64 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean);
}

/** The main line's changed files that sit in a folder the attempt changed too (which covers the same file). */
function nearby(mainFiles: string[], ownFiles: string[]): string[] {
  const folders = new Set(ownFiles.map((f) => posix.dirname(f)));
  return mainFiles.filter((f) => folders.has(posix.dirname(f)));
}

/** Puts the attempt's worktree back to exactly `sha`: checks may leave files behind, and a rebase needs a clean tree. */
async function restore(dir: string, sha: string) {
  await git(dir, ['rebase', '--abort'], { allowFail: true });
  await git(dir, ['reset', '--hard', '--quiet', sha]);
  await cleanWorktree(dir, '-ffdq');
}

/**
 * The task's checks on `sha`, one at a time: a command may commit, and the next run must still judge the commit that
 * will be pushed. A command that failed is run again up to twice, each time on that commit, so that one which fails by
 * chance does not throw away a finished change. One that could not run is not run again.
 */
async function recheck(dir: string, sha: string, checks: CheckSpec[], sandbox: CheckSandbox, timeoutS: number, log: (t: string) => void, hide?: readonly string[]): Promise<ChecksResult> {
  const putBack = () => git(dir, ['reset', '--hard', '--quiet', sha]);
  for (const check of checks) {
    for (let run = 1; ; run++) {
      // Not runChecks' `rerun`: that runs again in the files the run before left.
      const { result } = await runChecks([check], { cwd: dir, sandbox, timeoutS, log, hide });
      if (result.outcome === 'passed') {
        if (run > 1) log(`"${check.cmd}" failed at first and passed when it was run again (run ${run} of ${RERUNS + 1}).\n`);
        break;
      }
      if (result.outcome !== 'failed' || run > RERUNS) return result;
      log(`failed; run again (${run} of ${RERUNS})\n`);
      await putBack();
    }
    if ((await git(dir, ['rev-parse', 'HEAD'])).out !== sha) await putBack();
  }
  return { outcome: 'passed' };
}

export async function mergeAttempt(
  home: RunnerHome, p: MergePayload, log: (t: string) => void = () => {}, sandbox: CheckSandbox = checkSandbox({ home }, p.install),
  /** Installs the project's packages in the worktree before a recheck; says why when it could not. */
  install: (dir: string) => Promise<string | null> = async (dir) => (p.install ? installPackages({ home, log, hide }, dir, p.project.main_branch, p.install) : null),
  /** Texts to hide in what the checks print, before that output is cut to its end. */
  hide?: readonly string[],
): Promise<MergeResult> {
  const main = p.project.main_branch;
  const remoteMain = `refs/remotes/origin/${main}`;
  let repo: string;
  try { repo = await ensureClone(home, p.project); } catch (e) { return { outcome: 'error', detail: (e as Error).message }; }
  const wt = await ensureWorktree(home, p.project, p.task.id, p.attempt.n, p.head_sha).catch((e: Error) => e);
  if (wt instanceof Error) return { outcome: 'error', detail: wt.message };
  // Set once the files were seen at the built commit, before the merge moves them itself, and kept until it is merged:
  // a merge that was interrupted finds them elsewhere (rebased) and may carry on.
  const mark = mergeMarkRef(p.task.id, p.attempt.n);
  const drop = [
    () => removeAttempt(home, p.project, p.task.id, p.attempt.n),
    () => serial(repo, () => git(repo, ['update-ref', '-d', mark])),
  ];
  // For what is done once the change is on the main line: nothing that fails then may change the answer, so this never
  // throws. Every step is tried, and one line in all says why the first one that failed did.
  const tidy = async (steps: (() => Promise<unknown>)[]) => {
    let why: string | undefined;
    for (const step of steps) {
      try { await step(); } catch (e) { why ??= (e as Error).message; }
    }
    if (why !== undefined) log(`The change is on ${main}, but what this attempt left on this computer could not be cleared away: ${why.replace(/\s*[\r\n]+\s*/g, ' ')}\n`);
  };

  // Merges take their own turn. The repository's turn is held only around git work on the clone, so that a long run of
  // the checks does not stop other tasks from getting their files.
  return serial(`merge ${repo}`, async () => {
    try {
      // Only this attempt's own job uses the worktree now, so a lock that is there was left by a git command that was
      // killed (a runner stopped during an earlier merge), and it would stop the git commands to come.
      await removeKilledLocks(wt.dir, branchFor(p.task.id, p.attempt.n));
      for (let tries = 0; tries < PUSH_TRIES; tries++) {
        const tip = await serial(repo, async () => {
          await git(repo, ['fetch', 'origin', `+refs/heads/${main}:${remoteMain}`]);
          return (await git(repo, ['rev-parse', remoteMain])).out;
        });
        // Already there (a merge that was interrupted after its push): nothing to do, and the answer is the same.
        if ((await git(repo, ['merge-base', '--is-ancestor', p.head_sha, tip], { allowFail: true })).code === 0) {
          log(`already on ${main}\n`);
          await tidy(drop);
          return { outcome: 'merged', sha: p.head_sha };
        }
        // Anything added to the files after the build has been through neither the change rules, the tests nor the review.
        if (tries === 0 && (await git(repo, ['rev-parse', '--verify', '--quiet', mark], { allowFail: true })).out !== p.head_sha) {
          const head = (await git(wt.dir, ['rev-parse', 'HEAD'])).out;
          if (head !== p.head_sha) {
            const detail = `The files of this attempt are at commit ${head.slice(0, 12)}, not at ${p.head_sha.slice(0, 12)} which was built, so nothing was pushed.`;
            log(`${detail}\n`);
            return { outcome: 'error', detail };
          }
          await serial(repo, () => git(repo, ['update-ref', mark, head]));
        }
        // Every try starts from the commit that was built, so the main line's changes are counted from where it began.
        await restore(wt.dir, p.head_sha);
        const base = (await git(repo, ['merge-base', p.head_sha, tip])).out;
        if (base !== tip) {
          log(`${main} moved: rebasing ${branchFor(p.task.id, p.attempt.n)} onto it\n`);
          const rebase = await git(wt.dir, ['rebase', tip], { allowFail: true });
          if (rebase.code !== 0) {
            // A list that cannot be read counts as empty: the answer is then git's own reason.
            const files = await gitList(wt.dir, ['diff', '--ignore-submodules=dirty', '--name-only', '--diff-filter=U', '-z']).catch(() => []);
            await git(wt.dir, ['rebase', '--abort'], { allowFail: true });
            if (files.length === 0) {
              const detail = withReason(`The change could not be put on top of the newer work on ${main}. No file clashes, and nothing was pushed. Git said: `, reasonOf(rebase));
              log(`${detail}\n`);
              return { outcome: 'error', detail };
            }
            log(`conflict in ${files.map(shownPath).join(', ')}\n`);
            return { outcome: 'conflict', files, base: `origin/${main}` };
          }
        }
        // The one commit that may be pushed: what is checked below, whatever the checks then do in the worktree.
        const sha = (await git(wt.dir, ['rev-parse', 'HEAD'])).out;
        // sha === tip: the change is on the main line already, so there is nothing new to check.
        if (base !== tip && sha !== tip && p.task.checks.length > 0) {
          const near = nearby(await pathsChanged(repo, base, tip), await pathsChanged(repo, base, p.head_sha));
          if (near.length > 0) {
            log(`${main} changed files near this change (${near.slice(0, 20).join(', ')}): running the checks again\n`);
            const notInstalled = await install(wt.dir);
            if (notInstalled) return { outcome: 'error', detail: notInstalled };
            const result = await recheck(wt.dir, sha, p.task.checks, sandbox, p.timeout_s ?? CHECK_TIMEOUT_S, log, hide);
            if (result.outcome === 'failed') {
              const detail = `"${result.failed!.cmd}" failed once the change was combined with the newer work on ${main}, so nothing was pushed.`;
              log(`${detail}\n`);
              return { outcome: 'conflict', files: near.slice(0, 5000), base: `origin/${main}`, detail: detail.slice(0, 4000) };
            }
            if (result.outcome !== 'passed') {
              const detail = `The checks could not run again after ${main} moved, so nothing was pushed: ${result.detail}`;
              log(`${detail}\n`);
              return { outcome: 'error', detail: detail.slice(0, 4000) };
            }
          }
        }
        // A successful push also rewrites the clone's refs/remotes/origin/<main>, which another job's fetch in the
        // clone rewrites too: the push takes the repository's turn, so the two never collide on that ref's lock.
        const pushed = await serial(repo, () => git(wt.dir, ['push', 'origin', `${sha}:refs/heads/${main}`], { allowFail: true }));
        if (pushed.code === 0) {
          await tidy([() => serial(repo, () => git(repo, ['update-ref', remoteMain, sha])), ...drop]);
          log(`pushed ${sha.slice(0, 12)} to ${main}\n`);
          return { outcome: 'merged', sha };
        }
        const reason = reasonOf(pushed);
        const last = tries === PUSH_TRIES - 1;
        log(`push refused (${reason.replace(/\s*[\r\n]\s*/g, ' / ')})${last ? '' : '; trying again'}\n`);
        if (!last) continue;
        // Only a look at the main line tells a moving line from a server that refuses (a rule, a missing right).
        const now = await serial(repo, async () => {
          const fetched = await git(repo, ['fetch', 'origin', `+refs/heads/${main}:${remoteMain}`], { allowFail: true });
          return fetched.code === 0 ? (await git(repo, ['rev-parse', remoteMain])).out : null;
        });
        const refused = `The push to ${main} was refused ${PUSH_TRIES} times`;
        if (now === null) return { outcome: 'error', detail: withReason(`${refused}: `, reason) };
        if (now === tip) return { outcome: 'error', detail: withReason(`${refused}, although the main line did not move: `, reason) };
        break;
      }
      return { outcome: 'error', detail: `The push to ${main} was refused ${PUSH_TRIES} times because the main line kept moving.` };
    } catch (e) {
      return { outcome: 'error', detail: (e as Error).message };
    }
  });
}
