// Once a change is on the main line the merge answers 'merged', whatever fails while the computer clears up after it.
// Every fault here is one that stops root too: a lock file that is already there, or a config git cannot read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RunnerHome, createWorktree, mergeMarkRef } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, remoteMain, sh, tempDir } from './helpers/git.ts';

/** A key without a value: every git command that reads it fails, and says so on two lines. */
const DAMAGE = '[core]\n\teditor\n';
const CLEARING = /could not be cleared away/;

async function world(t: test.TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'built.txt'), 'built\n'); sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'build');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const repo = home.repoDir(project);
  const payload: MergePayload = {
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: wt.branch },
  };
  const lines: string[] = [];
  const merge = () => mergeAttempt(home, payload, (text) => lines.push(text));
  /** The one line about clearing up, without the line break that ends it. */
  const clearing = () => {
    const found = lines.filter((l) => CLEARING.test(l));
    assert.equal(found.length, 1, lines.join(''));
    assert.match(found[0], /^The change is on main, .+\n$/);
    const line = found[0].slice(0, -1);
    assert.doesNotMatch(line, /[\r\n]/);
    return line;
  };
  /** Makes the remote run `script` once it has taken a push. */
  const afterPush = (script: string) => {
    const hook = join(remote.remote, 'hooks', 'post-receive');
    writeFileSync(hook, `#!/bin/sh\n${script}\n`); chmodSync(hook, 0o755);
  };
  const lockOf = (ref: string) => join(repo, '.git', `${ref}.lock`);
  const left = () => ({
    worktree: existsSync(wt.dir),
    branch: sh(repo, 'for-each-ref', `refs/heads/${wt.branch}`) !== '',
    marker: sh(repo, 'for-each-ref', 'refs/merging') !== '',
  });
  return { remote, repo, wt, head, lines, merge, clearing, afterPush, lockOf, left };
}

const GONE = { worktree: false, branch: false, marker: false };

test('a marker that cannot be deleted after the push: still merged, with one line about clearing up', async (t) => {
  const w = await world(t);
  w.afterPush(`: > '${w.lockOf(mergeMarkRef('N-1', 1))}'`);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: w.head });
  assert.equal(remoteMain(w.remote.remote), w.head);
  assert.match(w.clearing(), /N-1-a1/);
  assert.ok(w.lines.includes(`pushed ${w.head.slice(0, 12)} to main\n`), w.lines.join(''));
  assert.deepEqual(w.left(), { ...GONE, marker: true });
});

test('a clone that git cannot read after the push: still merged, with the reason on one line', async (t) => {
  const w = await world(t);
  w.afterPush(`printf '[core]\\n\\teditor\\n' >> '${join(w.repo, '.git', 'config')}'`);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: w.head });
  assert.equal(remoteMain(w.remote.remote), w.head);
  assert.match(w.clearing(), /core\.editor/);
  assert.ok(w.lines.includes(`pushed ${w.head.slice(0, 12)} to main\n`), w.lines.join(''));
});

test('a remote-tracking ref that cannot be updated: the attempt and the marker are still cleared away', async (t) => {
  const w = await world(t);
  w.afterPush(`: > '${w.lockOf('refs/remotes/origin/main')}'`);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: w.head });
  w.clearing();
  assert.deepEqual(w.left(), GONE);
});

test('already on the main line and the marker cannot be deleted: still merged, with one line', async (t) => {
  const w = await world(t);
  sh(w.wt.dir, 'push', '-q', 'origin', 'HEAD:main');
  sh(w.repo, 'update-ref', mergeMarkRef('N-1', 1), w.head);
  const lock = w.lockOf(mergeMarkRef('N-1', 1));
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '');
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: w.head });
  assert.ok(w.lines.includes('already on main\n'), w.lines.join(''));
  w.clearing();
});

test('without a fault nothing is said about clearing up, and the worktree, the branch and the marker are gone', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.merge(), { outcome: 'merged', sha: w.head });
  assert.doesNotMatch(w.lines.join(''), CLEARING);
  assert.deepEqual(w.left(), GONE);
});

test('a fault before the push is still an error, and nothing is pushed', async (t) => {
  const w = await world(t);
  appendFileSync(join(w.repo, '.git', 'config'), DAMAGE);
  const r = await w.merge();
  assert.equal(r.outcome, 'error', JSON.stringify(r));
  assert.equal(remoteMain(w.remote.remote), w.remote.seed);
});
