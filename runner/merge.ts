// Puts a finished attempt on the main line: fast-forward when the main line has not moved, rebase when it has, then push.
// Merges to a project's main line happen only on the project's one machine, one at a time per repository (serial()),
// which is why no lock across machines is needed. A conflict is reported as a conflict, never forced.
// TODO (KL-016): run the checks again when the main line moved over files near the change.
import type { MergePayload, MergeResult } from '../shared/runner-api.ts';
import { RunnerHome, branchFor, ensureClone, ensureWorktree, git, dropAttemptFiles } from './git.ts';
import { serial } from './process.ts';

const PUSH_TRIES = 3;

export async function mergeAttempt(home: RunnerHome, p: MergePayload, log: (t: string) => void = () => {}): Promise<MergeResult> {
  const main = p.project.main_branch;
  const remoteMain = `refs/remotes/origin/${main}`;
  let repo: string;
  try { repo = await ensureClone(home, p.project); } catch (e) { return { outcome: 'error', detail: (e as Error).message }; }
  const wt = await ensureWorktree(home, p.project, p.task.id, p.attempt.n, p.head_sha).catch((e: Error) => e);
  if (wt instanceof Error) return { outcome: 'error', detail: wt.message };

  return serial(repo, async () => {
    try {
      for (let tries = 0; tries < PUSH_TRIES; tries++) {
        await git(repo, ['fetch', 'origin', `+refs/heads/${main}:${remoteMain}`]);
        const tip = (await git(repo, ['rev-parse', remoteMain])).out;
        // Already there (a merge that was interrupted after its push): nothing to do, and the answer is the same.
        if ((await git(repo, ['merge-base', '--is-ancestor', p.head_sha, tip], { allowFail: true })).code === 0) {
          log(`already on ${main}\n`);
          await dropAttemptFiles(home, p.project, p.task.id, p.attempt.n);
          return { outcome: 'merged', sha: p.head_sha };
        }
        const head = (await git(wt.dir, ['rev-parse', 'HEAD'])).out;
        if ((await git(repo, ['merge-base', '--is-ancestor', tip, head], { allowFail: true })).code !== 0) {
          log(`${main} moved: rebasing ${branchFor(p.task.id, p.attempt.n)} onto it\n`);
          const rebase = await git(wt.dir, ['rebase', remoteMain], { allowFail: true });
          if (rebase.code !== 0) {
            const files = (await git(wt.dir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).out.split('\n').filter(Boolean);
            await git(wt.dir, ['rebase', '--abort'], { allowFail: true });
            log(`conflict in ${files.join(', ') || 'some files'}\n`);
            return { outcome: 'conflict', files, base: `origin/${main}` };
          }
        }
        const pushed = await git(wt.dir, ['push', 'origin', `HEAD:refs/heads/${main}`], { allowFail: true });
        if (pushed.code === 0) {
          const sha = (await git(wt.dir, ['rev-parse', 'HEAD'])).out;
          await git(repo, ['update-ref', remoteMain, sha]);
          await dropAttemptFiles(home, p.project, p.task.id, p.attempt.n);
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
