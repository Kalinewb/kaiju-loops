// Puts a finished attempt on the main line: fast-forward when the main line has not moved, rebase when it has, then push.
// When the main line changed files near the attempt's (the same file or folder), the task's checks run again on the
// rebased commit first, so two changes that each pass alone cannot break the main line together.
// Merges to a project's main line happen only on the project's one machine, one at a time per repository (serial()),
// which is why no lock across machines is needed. A conflict is reported as a conflict, never forced.
import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import type { MergePayload, MergeResult } from '../shared/runner-api.ts';
import { runChecks } from './checks.ts';
import { RunnerHome, branchFor, ensureClone, ensureWorktree, git, gitEnv, removeAttempt } from './git.ts';
import { serial } from './process.ts';

const PUSH_TRIES = 3;
const CHECK_TIMEOUT_S = 600;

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
  await git(dir, ['clean', '-ffdq']);
}

export async function mergeAttempt(home: RunnerHome, p: MergePayload, log: (t: string) => void = () => {}): Promise<MergeResult> {
  const main = p.project.main_branch;
  const remoteMain = `refs/remotes/origin/${main}`;
  let repo: string;
  try { repo = await ensureClone(home, p.project); } catch (e) { return { outcome: 'error', detail: (e as Error).message }; }
  const wt = await ensureWorktree(home, p.project, p.task.id, p.attempt.n, p.head_sha).catch((e: Error) => e);
  if (wt instanceof Error) return { outcome: 'error', detail: wt.message };
  const drop = () => removeAttempt(home, p.project, p.task.id, p.attempt.n);

  // Merges take their own turn. The repository's turn is held only around git work on the clone, so that a long run of
  // the checks does not stop other tasks from getting their files.
  return serial(`merge ${repo}`, async () => {
    try {
      for (let tries = 0; tries < PUSH_TRIES; tries++) {
        const tip = await serial(repo, async () => {
          await git(repo, ['fetch', 'origin', `+refs/heads/${main}:${remoteMain}`]);
          return (await git(repo, ['rev-parse', remoteMain])).out;
        });
        // Already there (a merge that was interrupted after its push): nothing to do, and the answer is the same.
        if ((await git(repo, ['merge-base', '--is-ancestor', p.head_sha, tip], { allowFail: true })).code === 0) {
          log(`already on ${main}\n`);
          await drop();
          return { outcome: 'merged', sha: p.head_sha };
        }
        // Every try starts from the commit that was built, so the main line's changes are counted from where it began.
        await restore(wt.dir, p.head_sha);
        const base = (await git(repo, ['merge-base', p.head_sha, tip])).out;
        if (base !== tip) {
          log(`${main} moved: rebasing ${branchFor(p.task.id, p.attempt.n)} onto it\n`);
          const rebase = await git(wt.dir, ['rebase', tip], { allowFail: true });
          if (rebase.code !== 0) {
            const files = (await git(wt.dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).out.split('\n').filter(Boolean);
            await git(wt.dir, ['rebase', '--abort'], { allowFail: true });
            log(`conflict in ${files.join(', ') || 'some files'}\n`);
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
            const { result } = await runChecks(p.task.checks, { cwd: wt.dir, timeoutS: CHECK_TIMEOUT_S, log });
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
        const pushed = await git(wt.dir, ['push', 'origin', `${sha}:refs/heads/${main}`], { allowFail: true });
        if (pushed.code === 0) {
          await serial(repo, () => git(repo, ['update-ref', remoteMain, sha]));
          await drop();
          log(`pushed ${sha.slice(0, 12)} to ${main}\n`);
          return { outcome: 'merged', sha };
        }
        log(`push refused (${pushed.err.trim().split('\n')[0]}); trying again\n`);
      }
      return { outcome: 'error', detail: `The push to ${main} was refused ${PUSH_TRIES} times because the main line kept moving.` };
    } catch (e) {
      return { outcome: 'error', detail: (e as Error).message };
    }
  });
}
