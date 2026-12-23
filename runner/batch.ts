// The whole test suite on one commit of a project's main line (KL-018). A throwaway detached checkout of exactly that commit,
// every command run on its own (so one that fails does not hide the others), and the checkout removed however the job ends.
// "Not run" is not "red": a command that cannot start or runs too long, a stop, or a commit that is not there says nothing
// about the code.
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runChecks } from './checks.ts';
import { ensureClone, git, safeName } from './git.ts';
import { installPackages } from './install.ts';
import type { ProjectRef } from './git.ts';
import type { JobEnv } from './jobs.ts';
import { serial } from './process.ts';
import { checkSandbox } from './run-sandbox.ts';
import type { BatchFailure, BatchPayload, BatchResult } from '../shared/runner-api.ts';

const SHA = /^[0-9a-f]{7,64}$/;
const notRun = (detail: string): BatchResult => ({ outcome: 'not_run', detail: detail.slice(0, 4000) });

/** The commit's full id when the clone holds it (after a fetch), or null. */
async function commitOf(repo: string, sha: string): Promise<string | null> {
  const r = await git(repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { allowFail: true });
  return r.code === 0 && r.out ? r.out : null;
}

export async function runBatchJob(env: JobEnv, p: BatchPayload): Promise<BatchResult> {
  if (p.checks.length === 0) return notRun('There are no tests to run for this project, so nothing can be said about the code.');
  const missing = 'The commit to test is not on the project\'s repository, so the tests were not run.';
  if (!SHA.test(p.sha)) return notRun(missing);
  const ref: ProjectRef = { id: p.project.id, key: p.project.key, repo_url: p.project.repo_url, main_branch: p.project.main_branch };
  let repo: string;
  let full: string | null;
  try {
    repo = await ensureClone(env.home, ref);
    full = await commitOf(repo, p.sha);
    if (!full) {
      await serial(repo, () => git(repo, ['fetch', 'origin', p.sha], { allowFail: true }));
      full = await commitOf(repo, p.sha);
    }
  } catch (e) {
    env.log(`${(e as Error).message}\n`);
    return notRun('The project\'s repository could not be reached, so the tests were not run.');
  }
  if (!full) return notRun(missing);
  const commit = full;
  // Only a commit of the remote main line says something about it: one that exists only in this clone (a merge a failed push
  // left behind, an attempt branch) must not be tested as if it were. ensureClone has just fetched the main branch.
  try {
    const anc = await git(repo, ['merge-base', '--is-ancestor', commit, `refs/remotes/origin/${ref.main_branch}`], { allowFail: true });
    if (anc.code === 1) return notRun(missing);
    if (anc.code !== 0) throw new Error(anc.err.trim() || `git merge-base exit ${anc.code}`);
  } catch (e) {
    env.log(`${(e as Error).message}\n`);
    return notRun('The project\'s repository could not be reached, so the tests were not run.');
  }

  const dir = join(env.home.root, 'worktrees', safeName(ref.key), `batch-${randomUUID()}`);
  try {
    try {
      await serial(repo, async () => {
        mkdirSync(dirname(dir), { recursive: true });
        await git(repo, ['worktree', 'add', '--detach', dir, commit]);
      });
    } catch (e) {
      env.log(`${(e as Error).message}\n`);
      return notRun('The files of that commit could not be put in place on this machine, so the tests were not run.');
    }
    env.log(`batch ${p.batch_id} on ${commit.slice(0, 12)}\n`);
    const tree = (await git(dir, ['rev-parse', 'HEAD^{tree}'])).out;
    const failures: BatchFailure[] = [];
    const notInstalled = p.install ? await installPackages(env, dir, ref.main_branch, p.install) : null;
    if (notInstalled) return notRun(notInstalled);
    const sandbox = checkSandbox(env, p.install);
    for (const spec of p.checks) {
      // One command at a time, the whole suite layer, nothing skipped: a pass that was kept would hide a break.
      const { result, runs } = await runChecks([spec], { cwd: dir, sandbox, timeoutS: p.timeout_s, treeSha: tree, expectedCommit: commit, layer: 'full', signal: env.signal, log: env.log, clock: env.now, hide: env.hide });
      for (const r of runs) env.emit({ id: randomUUID(), kind: 'check_run', data: r.report });
      if (result.outcome === 'could_not_run') return notRun(result.detail ?? 'A test command could not be run, so nothing can be said about the code.');
      if (result.outcome === 'failed') failures.push({ cmd: spec.cmd, expect: spec.expect, exit: result.failed?.exit ?? null });
    }
    if (env.signal.aborted) return notRun('The job was stopped before the tests were finished.');
    return failures.length ? { outcome: 'red', failures } : { outcome: 'green' };
  } finally {
    await serial(repo, async () => {
      if ((await git(repo, ['worktree', 'remove', '--force', dir], { allowFail: true })).code !== 0) rmSync(dir, { recursive: true, force: true });
      await git(repo, ['worktree', 'prune'], { allowFail: true });
    });
  }
}
