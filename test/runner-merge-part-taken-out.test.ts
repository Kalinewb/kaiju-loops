// A rebase skips a commit whose change the main line already has, also when a later commit took that change back out.
// When the attempt has other commits, those are still added: the merge must then look whether all of the change is there,
// so that a change never goes in by halves.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHome, createWorktree, discardAttempt } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const PART = 'Part of this change was already on main and has been taken back out since, so it was not merged.';
const STOPPED = { outcome: 'error', detail: 'The merge was stopped, so nothing was pushed.' };
const conflict = (detail: string) => ({ outcome: 'conflict', files: ['built.txt', 'more.txt'], base: 'origin/main', detail, why: 'taken_out' });

const FIRST = { 'built.txt': 'built\n' }, SECOND = { 'more.txt': 'more\n' };

/** An attempt of two commits, one file each, and newer work on the main line, so that the merge rebases it. */
async function attempted(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  for (const [i, files] of [FIRST, SECOND].entries()) {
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
  /** A file as the remote's main line has it; null when it is not there. */
  const onMain = (path: string) => sh(remote.remote, 'ls-tree', '--name-only', 'main', '--', path) ? sh(remote.remote, 'show', `main:${path}`) : null;
  return { remote: remote.remote, home, project, repo: home.repoDir(project), dir: wt.dir, head, merge, logged, revert, onMain };
}

/** Another task's commit that makes the same change as one of the attempt's. */
const sameByAnother = (remote: string, files: Record<string, string>) => pushCommit(remote, files, 'the same change, by another task');

test('the first of two commits was made by another task and reverted: a conflict, and nothing is pushed', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(sameByAnother(w.remote, FIRST));
  assert.deepEqual(await w.merge(), conflict(PART));
  assert.equal(remoteMain(w.remote), tip);
  assert.ok(w.logged.includes(`${PART}\n`), w.logged.join(''));
});

test('the second of two commits was made by another task and reverted: a conflict, and nothing is pushed', async (t) => {
  const w = await attempted(t);
  const tip = w.revert(sameByAnother(w.remote, SECOND));
  assert.deepEqual(await w.merge(), conflict(PART));
  assert.equal(remoteMain(w.remote), tip);
});

test('the other task\'s same commit still stands: the rest is merged, and the main line holds both parts', async (t) => {
  const w = await attempted(t);
  sameByAnother(w.remote, FIRST);
  const result = await w.merge();
  assert.deepEqual(result, { outcome: 'merged', sha: remoteMain(w.remote) });
  assert.equal(w.onMain('built.txt'), 'built');
  assert.equal(w.onMain('more.txt'), 'more');
});

test('the same commit stands and a later commit changed the same lines: the rest is merged', async (t) => {
  const w = await attempted(t);
  sameByAnother(w.remote, FIRST);
  pushCommit(w.remote, { 'built.txt': 'changed since\n' }, 'later work');
  const result = await w.merge();
  assert.deepEqual(result, { outcome: 'merged', sha: remoteMain(w.remote) });
  assert.equal(w.onMain('built.txt'), 'changed since');
  assert.equal(w.onMain('more.txt'), 'more');
});

test('no commit was skipped on a main line that moved: merged, and the main line holds both', async (t) => {
  const w = await attempted(t);
  const result = await w.merge();
  assert.deepEqual(result, { outcome: 'merged', sha: remoteMain(w.remote) });
  assert.equal(w.onMain('built.txt'), 'built');
  assert.equal(w.onMain('more.txt'), 'more');
});

for (const [name, theirs] of [['all of the change', [FIRST, SECOND]], ['part of the change', [FIRST]]] as const) {
  test(`a stop in a merge where ${name} was taken out: the stop is answered, and the attempt's commits are kept`, async (t) => {
    const w = await attempted(t);
    let tip = '';
    for (const files of theirs) tip = w.revert(sameByAnother(w.remote, files));
    assert.deepEqual(await w.merge(AbortSignal.abort()), STOPPED);
    assert.equal(remoteMain(w.remote), tip);
    assert.equal(sh(w.dir, 'rev-parse', 'HEAD'), w.head, 'the files are at the attempt\'s own commit');
    assert.equal(sh(w.repo, 'rev-parse', 'refs/heads/loop/N-1-a1'), w.head, 'and so is its branch');
    await discardAttempt(w.home, w.project, 'N-1', 1, 1000);
    assert.equal(sh(w.repo, 'rev-parse', 'refs/attempts/N-1/1000'), w.head);
  });
}
