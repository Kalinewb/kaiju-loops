import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { RunnerHome, createWorktree, ensureClone } from '../runner/git.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

/** A clone of remote A, and a second remote B whose main line holds something A does not. */
async function world() {
  const a = makeRemote(), b = makeRemote(); const root = tempDir('vibmngr-home-');
  const bTip = pushCommit(b.remote, { 'b.txt': 'b' }, 'only in B');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: a.remote, main_branch: 'main' };
  const repo = await ensureClone(home, project);
  return { a, b, bTip, home, project, repo, close() { a.close(); b.close(); rmSync(root, { recursive: true, force: true }); } };
}
const tracked = (repo: string) => sh(repo, 'rev-parse', 'refs/remotes/origin/main');

test('a changed address is followed: work starts from the new repository and is pushed to it', async (t) => {
  const w = await world(); t.after(w.close);
  const wt = await createWorktree(w.home, { ...w.project, repo_url: w.b.remote }, 'N-1', 1);
  assert.equal(wt.baseSha, w.bTip);
  assert.ok(existsSync(join(wt.dir, 'b.txt')));
  writeFileSync(join(wt.dir, 'work.txt'), 'work'); sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'work');
  sh(wt.dir, 'push', '-q', 'origin', 'HEAD:main');
  assert.equal(remoteMain(w.b.remote), sh(wt.dir, 'rev-parse', 'HEAD'));
  assert.equal(remoteMain(w.a.remote), w.a.seed, 'the old repository has not moved');
});

test('a new project with the key of a removed one gets its own code', async (t) => {
  const w = await world(); t.after(w.close);
  const repo = await ensureClone(w.home, { id: 'p2', key: 'N', repo_url: w.b.remote, main_branch: 'main' });
  assert.equal(repo, w.repo);
  assert.equal(tracked(repo), w.bTip);
});

test('a new address that cannot be reached fails, the old one is not used, and a good one then works', async (t) => {
  const w = await world(); t.after(w.close);
  pushCommit(w.a.remote, { 'a.txt': 'a' }, 'later in A');
  const bad = { ...w.project, repo_url: join(w.a.root, 'nothing-here.git') };
  await assert.rejects(ensureClone(w.home, bad), /git fetch failed/);
  await assert.rejects(createWorktree(w.home, bad, 'N-1', 1), /git fetch failed/);
  assert.equal(tracked(w.repo), w.a.seed, 'nothing was fetched from the old repository');
  await ensureClone(w.home, { ...w.project, repo_url: w.b.remote });
  assert.equal(tracked(w.repo), w.bTip);
});

test('with no address the clone keeps fetching from the one it has', async (t) => {
  const w = await world(); t.after(w.close);
  const moved = pushCommit(w.a.remote, { 'a.txt': 'a' }, 'later in A');
  await ensureClone(w.home, { ...w.project, repo_url: null });
  assert.equal(tracked(w.repo), moved);
});

test('an unchanged address writes nothing to the clone config', async (t) => {
  const w = await world(); t.after(w.close);
  const config = () => readFileSync(join(w.repo, '.git', 'config'), 'utf8');
  const before = config();
  await ensureClone(w.home, w.project);
  assert.equal(config(), before);
});

test('a folder given as a relative path means the same folder as when cloning', async (t) => {
  const w = await world(); t.after(w.close);
  await ensureClone(w.home, { ...w.project, repo_url: relative(process.cwd(), w.b.remote) });
  assert.equal(tracked(w.repo), w.bTip);
});

test('an address that looks like an option is taken as an address', async (t) => {
  const w = await world(); t.after(w.close);
  await assert.rejects(ensureClone(w.home, { ...w.project, repo_url: '--push' }), /git fetch failed/);
  assert.equal(sh(w.repo, 'config', '--local', '--get', 'remote.origin.url'), '--push');
});
