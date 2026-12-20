import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEEP_ATTEMPTS_MS, RunnerHome, branchFor, changedFiles, createWorktree, discardAttempt, ensureClone, ensureWorktree, git, pruneAllAttemptRefs, pruneAttemptRefs, removeAttempt, safeName } from '../runner/git.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { rmSync } from 'node:fs';

function world() {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  return { remote, home, project, root, close() { remote.close(); rmSync(root, { recursive: true, force: true }); } };
}
const commitIn = (dir: string, file: string, text: string) => { writeFileSync(join(dir, file), text); sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', `add ${file}`); return sh(dir, 'rev-parse', 'HEAD'); };

test('the first use clones the project into repos/<project>/ with no files checked out', async (t) => {
  const w = world(); t.after(w.close);
  const repo = await ensureClone(w.home, w.project);
  assert.equal(repo, join(w.root, 'repos', 'N'));
  assert.equal(sh(repo, 'rev-parse', 'refs/remotes/origin/main'), w.remote.seed);
  assert.equal(existsSync(join(repo, 'README.md')), false, 'the clone itself holds no working files');
  const moved = pushCommit(w.remote.remote, { 'b.txt': 'b' }, 'second');
  await ensureClone(w.home, w.project);
  assert.equal(sh(repo, 'rev-parse', 'refs/remotes/origin/main'), moved, 'and later use brings it up to date');
});

test('a project with no repository address cannot be cloned, and says so', async (t) => {
  const w = world(); t.after(w.close);
  await assert.rejects(ensureClone(w.home, { ...w.project, repo_url: null }), /no repository address/);
});

test('an attempt gets a worktree on loop/<task>-a<n> from the tip of the main line', async (t) => {
  const w = world(); t.after(w.close);
  const tip = pushCommit(w.remote.remote, { 'b.txt': 'b' }, 'second');
  const wt = await createWorktree(w.home, w.project, 'N-7', 2);
  assert.equal(wt.dir, join(w.root, 'worktrees', 'N', 'N-7-a2'));
  assert.equal(wt.branch, 'loop/N-7-a2'); assert.equal(branchFor('N-7', 2), wt.branch);
  assert.equal(wt.baseSha, tip);
  assert.equal(sh(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'loop/N-7-a2');
  assert.equal(readFileSync(join(wt.dir, 'b.txt'), 'utf8'), 'b');
  // Making it again replaces a leftover of the same name.
  commitIn(wt.dir, 'junk.txt', 'x');
  const again = await createWorktree(w.home, w.project, 'N-7', 2);
  assert.equal(existsSync(join(again.dir, 'junk.txt')), false);
});

test('two attempts at once have their own worktrees', async (t) => {
  const w = world(); t.after(w.close);
  const [a, b] = await Promise.all([createWorktree(w.home, w.project, 'N-1', 1), createWorktree(w.home, w.project, 'N-2', 1)]);
  assert.notEqual(a.dir, b.dir);
  assert.ok(existsSync(join(a.dir, 'README.md')) && existsSync(join(b.dir, 'README.md')));
});

test('a discarded attempt keeps its commits under refs/attempts/<task>/<time>, and its worktree and branch go', async (t) => {
  const w = world(); t.after(w.close);
  const wt = await createWorktree(w.home, w.project, 'N-1', 1);
  const sha = commitIn(wt.dir, 'x.txt', 'x');
  const kept = await discardAttempt(w.home, w.project, 'N-1', 1, 1_700_000_000_000);
  assert.equal(kept, 'refs/attempts/N-1/1700000000000');
  const repo = w.home.repoDir(w.project);
  assert.equal(sh(repo, 'rev-parse', kept!), sha);
  assert.equal(existsSync(wt.dir), false);
  assert.notEqual((await git(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/loop/N-1-a1'], { allowFail: true })).code, 0, 'the branch is gone');
});

test('an attempt that made no commits keeps nothing; discarding twice is harmless', async (t) => {
  const w = world(); t.after(w.close);
  await createWorktree(w.home, w.project, 'N-1', 1);
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 5), null);
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 6), null);
  assert.equal(await discardAttempt(w.home, { ...w.project, key: 'Z' }, 'N-1', 1, 6), null, 'and a project never cloned has nothing to discard');
});

test('two attempts discarded in the same millisecond keep both', async (t) => {
  const w = world(); t.after(w.close);
  const a = await createWorktree(w.home, w.project, 'N-1', 1); commitIn(a.dir, 'a.txt', 'a');
  const b = await createWorktree(w.home, w.project, 'N-1', 2); commitIn(b.dir, 'b.txt', 'b');
  const one = await discardAttempt(w.home, w.project, 'N-1', 1, 1000), two = await discardAttempt(w.home, w.project, 'N-1', 2, 1000);
  assert.notEqual(one, two);
});

test('kept attempts older than 14 days are deleted, younger ones stay', async (t) => {
  const w = world(); t.after(w.close);
  const now = 2_000_000_000_000;
  const old = await createWorktree(w.home, w.project, 'N-1', 1); commitIn(old.dir, 'a.txt', 'a');
  const fresh = await createWorktree(w.home, w.project, 'N-2', 1); commitIn(fresh.dir, 'b.txt', 'b');
  await discardAttempt(w.home, w.project, 'N-1', 1, now - KEEP_ATTEMPTS_MS - 1);
  await discardAttempt(w.home, w.project, 'N-2', 1, now - KEEP_ATTEMPTS_MS + 60_000);
  const repo = w.home.repoDir(w.project);
  assert.deepEqual(await pruneAttemptRefs(repo, now), [`refs/attempts/N-1/${now - KEEP_ATTEMPTS_MS - 1}`]);
  assert.equal(sh(repo, 'for-each-ref', '--format=%(refname)', 'refs/attempts'), `refs/attempts/N-2/${now - KEEP_ATTEMPTS_MS + 60_000}`);
  assert.deepEqual(await pruneAllAttemptRefs(w.home, now + 2 * KEEP_ATTEMPTS_MS), [`refs/attempts/N-2/${now - KEEP_ATTEMPTS_MS + 60_000}`]);
  assert.deepEqual(await pruneAllAttemptRefs(new RunnerHome(join(w.root, 'none')), now), []);
});

test('a worktree that is gone is made again from its branch', async (t) => {
  const w = world(); t.after(w.close);
  const wt = await createWorktree(w.home, w.project, 'N-1', 1);
  const sha = commitIn(wt.dir, 'x.txt', 'x');
  rmSync(wt.dir, { recursive: true, force: true });
  const back = await ensureWorktree(w.home, w.project, 'N-1', 1, sha);
  assert.equal(sh(back.dir, 'rev-parse', 'HEAD'), sha);
  // And with the branch gone too, from the commit (git keeps the objects until it tidies up).
  await removeAttempt(w.home, w.project, 'N-1', 1);
  const again = await ensureWorktree(w.home, w.project, 'N-1', 1, sha);
  assert.equal(sh(again.dir, 'rev-parse', 'HEAD'), sha);
});

test('the changed files of an attempt, and folder names the server cannot bend', async (t) => {
  const w = world(); t.after(w.close);
  const wt = await createWorktree(w.home, w.project, 'N-1', 1);
  const head = commitIn(wt.dir, 'x.txt', 'x');
  assert.deepEqual(await changedFiles(wt.dir, wt.baseSha, head), ['x.txt']);
  assert.ok(!safeName('../../etc').includes('/'));
  assert.ok(!safeName('..').startsWith('.'));
  assert.equal(safeName(''), '_');
  assert.equal(new RunnerHome('/h').worktreeDir({ key: '../x' }, 'a/b', 1).startsWith('/h/worktrees/'), true);
});
