// Discarding an attempt when git cannot read the project's clone: nothing is removed until git has said whether there
// is something to keep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitError, RunnerHome, createWorktree, discardAttempt } from '../runner/git.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

function world(root = tempDir('vibmngr-home-')) {
  const remote = makeRemote();
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  return { remote, home, project, root, close() { remote.close(); rmSync(root, { recursive: true, force: true }); } };
}

/** An attempt with one commit and one file that was not committed. */
async function work(w: ReturnType<typeof world>) {
  const wt = await createWorktree(w.home, w.project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'done.txt'), 'done');
  sh(wt.dir, 'add', 'done.txt'); sh(wt.dir, 'commit', '-q', '-m', 'done');
  writeFileSync(join(wt.dir, 'open.txt'), 'open');
  return { ...wt, sha: sh(wt.dir, 'rev-parse', 'HEAD'), repo: w.home.repoDir(w.project) };
}

/** Each breaks the clone and returns how to mend it. */
const faults: Record<string, (repo: string) => () => void> = {
  'a damaged config': (repo) => {
    const file = join(repo, '.git', 'config'), before = readFileSync(file);
    appendFileSync(file, '[broken\n');
    return () => writeFileSync(file, before);
  },
  'a missing HEAD': (repo) => {
    const file = join(repo, '.git', 'HEAD');
    renameSync(file, `${file}.away`);
    return () => renameSync(`${file}.away`, file);
  },
};

async function survives(w: ReturnType<typeof world>, fault: (repo: string) => () => void) {
  const a = await work(w);
  const mend = fault(a.repo);
  await assert.rejects(discardAttempt(w.home, w.project, 'N-1', 1, 1000), (e: Error) => {
    assert.ok(e instanceof GitError);
    assert.match(e.message, /^git rev-parse failed: fatal: /);
    return true;
  });
  assert.equal(readFileSync(join(a.dir, 'done.txt'), 'utf8'), 'done');
  assert.equal(readFileSync(join(a.dir, 'open.txt'), 'utf8'), 'open');
  mend();
  assert.equal(sh(a.repo, 'rev-parse', `refs/heads/${a.branch}`), a.sha, 'the branch is still there');
  const kept = await discardAttempt(w.home, w.project, 'N-1', 1, 2000);
  assert.equal(kept, 'refs/attempts/N-1/2000');
  assert.equal(sh(a.repo, 'rev-parse', kept!), a.sha);
  assert.equal(existsSync(a.dir), false);
}

for (const [name, fault] of Object.entries(faults)) {
  test(`${name} in the clone: the work stays, and is kept once git can read it again`, async (t) => {
    const w = world(); t.after(w.close);
    await survives(w, fault);
  });
}

test('a repository around the runner folder does not answer for a clone that cannot be read', async (t) => {
  const outer = tempDir('vibmngr-outer-');
  sh(outer, 'init', '-q');
  const w = world(join(outer, 'home'));
  t.after(() => { w.close(); rmSync(outer, { recursive: true, force: true }); });
  await survives(w, faults['a missing HEAD']);
});

test('an attempt whose branch is gone is removed, and nothing is kept', async (t) => {
  const w = world(); t.after(w.close);
  const a = await work(w);
  sh(a.repo, 'update-ref', '-d', `refs/heads/${a.branch}`);
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 1000), null);
  assert.equal(existsSync(a.dir), false);
});

test('no commits, a second discard and a project never cloned give null', async (t) => {
  const w = world(); t.after(w.close);
  await createWorktree(w.home, w.project, 'N-1', 1);
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 1000), null);
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 2000), null);
  assert.equal(await discardAttempt(w.home, { ...w.project, key: 'Z' }, 'N-1', 1, 3000), null);
});
