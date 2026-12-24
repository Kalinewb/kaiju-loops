// A rebase skips a commit whose change the main line already has, also when a later commit took that change back out. A
// merge that is then left with nothing to add looks whether the change is still there before it says it is merged.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runMerge, type JobEnv } from '../runner/jobs.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const TAKEN_OUT = 'This change was already on main and has been taken back out since, so it was not merged.';
const takenOut = (files: string[]) => ({ outcome: 'conflict', files, base: 'origin/main', detail: TAKEN_OUT, why: 'taken_out' });

/** An attempt of one commit per entry of `commits`, and newer work on the main line, so that the merge rebases it. */
async function attempted(t: TestContext, commits: Record<string, string>[] = [{ 'built.txt': 'built\n' }]) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  for (const [i, files] of commits.entries()) {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(wt.dir, path), text);
    sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', `the change, part ${i + 1}`);
  }
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const payload: MergePayload = {
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  };
  const logged: string[] = [];
  const merge = (signal?: AbortSignal) => mergeAttempt(home, payload, (line) => { logged.push(line); }, undefined, undefined, undefined, signal);
  pushCommit(remote.remote, { 'other.txt': 'other\n' }, 'newer work');
  /** Reverts a commit of the main line with git's own revert. Returns the new commit. */
  const revert = (commit: string) => {
    const clone = tempDir('vibmngr-revert-');
    try {
      sh(clone, 'clone', '-q', remote.remote, '.');
      sh(clone, 'revert', '--no-edit', commit);
      sh(clone, 'push', '-q', 'origin', 'HEAD:main');
      return sh(clone, 'rev-parse', 'HEAD');
    } finally { rmSync(clone, { recursive: true, force: true }); }
  };
  /**
   * A first merge job whose rebased push arrives, and which ends without knowing it: the answer is lost and the remote is
   * out of reach right after. Returns the pushed commit, with the remote and the hook put right again.
   */
  const pushUnanswered = async () => {
    const hook = join(sh(wt.dir, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks'), 'pre-push');
    writeFileSync(hook, [
      '#!/bin/sh',
      'read local_ref local_sha remote_ref remote_sha',
      'git push -q --no-verify "$2" "$local_sha:$remote_ref" || exit 2',
      'mv "$2" "$2.away"',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    assert.equal((await merge()).outcome, 'error');
    renameSync(`${remote.remote}.away`, remote.remote);
    rmSync(hook);
    assert.equal(existsSync(wt.dir), true, 'the worktree is still there');
    const pushed = remoteMain(remote.remote);
    assert.notEqual(pushed, head, 'the attempt was rebased');
    return pushed;
  };
  const env = { home, now: () => 1000, log: (line: string) => { logged.push(line); } } as unknown as JobEnv;
  return { remote: remote.remote, repo: home.repoDir(project), dir: wt.dir, head, payload, env, merge, logged, revert, pushUnanswered };
}

/** Another task's commit that makes the same change as the attempt's. */
const sameByAnother = (remote: string) => pushCommit(remote, { 'built.txt': 'built\n' }, 'the same change, by another task');

test('the same change was made by another commit and then reverted: a conflict, and nothing is pushed', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(sameByAnother(w.remote));
  assert.deepEqual(await w.merge(), takenOut(['built.txt']));
  assert.equal(remoteMain(w.remote), tip);
  assert.ok(w.logged.includes(`${TAKEN_OUT}\n`), w.logged.join(''));
});

test('the same change was made by another commit that stands: merged with that commit', async (t) => {
  const w = await attempted(t);
  const theirs = sameByAnother(w.remote);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: theirs });
  assert.equal(remoteMain(w.remote), theirs);
});

test('the attempt\'s own push arrived unknown to the first job and was reverted: a conflict, and nothing is pushed', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(await w.pushUnanswered());
  assert.deepEqual(await w.merge(), takenOut(['built.txt']));
  assert.equal(remoteMain(w.remote), tip);
});

test('one of the attempt\'s two commits was reverted: a conflict with all the attempt\'s files', async (t) => {
  const w = await attempted(t, [{ 'built.txt': 'built\n' }, { 'more.txt': 'more\n' }]);
  const tip = w.revert(await w.pushUnanswered());
  assert.deepEqual(await w.merge(), takenOut(['built.txt', 'more.txt']));
  assert.equal(remoteMain(w.remote), tip);
});

test('the change was reverted and the revert was reverted: merged', async (t) => {
  const w = await attempted(t);
  const back = w.revert(w.revert(await w.pushUnanswered()));
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: back });
  assert.equal(remoteMain(w.remote), back);
});

test('a later commit changed the same lines: merged', async (t) => {
  const w = await attempted(t);
  const theirs = sameByAnother(w.remote);
  const tip = pushCommit(w.remote, { 'built.txt': 'changed since\n' }, 'later work');
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: theirs });
  assert.equal(remoteMain(w.remote), tip);
});

test('after the conflict the merge job leaves no worktree, and the attempt\'s commit is kept', async (t) => {
  const w = await attempted(t);
  w.revert(sameByAnother(w.remote));
  assert.deepEqual(await runMerge(w.env, w.payload), takenOut(['built.txt']));
  assert.equal(existsSync(w.dir), false);
  assert.equal(sh(w.repo, 'rev-parse', 'refs/attempts/N-1/1000'), w.head);
});

test('a stopped merge of a change that was taken out ends as the stop, so the attempt is kept', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(sameByAnother(w.remote));
  assert.deepEqual(await w.merge(AbortSignal.abort()), { outcome: 'error', detail: 'The merge was stopped, so nothing was pushed.' });
  assert.equal(remoteMain(w.remote), tip);
});
