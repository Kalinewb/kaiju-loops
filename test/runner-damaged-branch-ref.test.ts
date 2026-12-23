// An empty or garbled ref file in the project's clone, as a disk fault leaves it: git ends with the same exit code as for
// a ref that is not there, but nothing may be removed, and nothing may be said to be missing, on the strength of that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GitError, RunnerHome, createWorktree, discardAttempt, markBuilding, mergeMarkRef, resumeWork } from '../runner/git.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

function world(t: { after(fn: () => unknown): void }) {
  const remote = makeRemote();
  const root = tempDir('vibmngr-home-');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  return { home, project, repo: home.repoDir(project) };
}

/** An attempt with one commit and one file that was not committed. */
async function work(w: ReturnType<typeof world>) {
  const wt = await createWorktree(w.home, w.project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'done.txt'), 'done');
  sh(wt.dir, 'add', 'done.txt'); sh(wt.dir, 'commit', '-q', '-m', 'done');
  writeFileSync(join(wt.dir, 'open.txt'), 'open');
  return { ...wt, sha: sh(wt.dir, 'rev-parse', 'HEAD'), file: join(w.repo, '.git', 'refs', 'heads', wt.branch) };
}

function assertFilesStay(dir: string) {
  assert.equal(readFileSync(join(dir, 'done.txt'), 'utf8'), 'done');
  assert.equal(readFileSync(join(dir, 'open.txt'), 'utf8'), 'open');
}

/** git cannot be asked about a damaged ref in words that stay the same, so only our own are checked. */
const unreadable = (ref: string) => (e: Error) => {
  assert.ok(e instanceof GitError);
  assert.ok(e.message.startsWith(`git rev-parse failed: ${ref} is there but cannot be read`), e.message);
  assert.doesNotMatch(e.message, /[\r\n]/);
  return true;
};

const damage = { emptied: '', garbled: 'not a commit\n\u0000\u0001' };

for (const [how, text] of Object.entries(damage)) {
  test(`an ${how === 'emptied' ? 'emptied' : 'overwritten'} branch file (${how}): nothing is removed, and the work is kept once the file is back`, async (t) => {
    const w = world(t);
    const a = await work(w);
    sh(w.repo, 'update-ref', mergeMarkRef('N-1', 1), a.sha);
    const before = readFileSync(a.file);
    writeFileSync(a.file, text);

    await assert.rejects(discardAttempt(w.home, w.project, 'N-1', 1, 1000), unreadable(`refs/heads/${a.branch}`));
    assertFilesStay(a.dir);
    assert.equal(readFileSync(a.file, 'utf8'), text, 'the branch file is left as it was found');
    assert.equal(sh(w.repo, 'rev-parse', mergeMarkRef('N-1', 1)), a.sha, 'and so is the merge marker');

    writeFileSync(a.file, before);
    const kept = await discardAttempt(w.home, w.project, 'N-1', 1, 2000);
    assert.equal(kept, 'refs/attempts/N-1/2000');
    assert.equal(sh(w.repo, 'rev-parse', kept!), a.sha);
    assert.equal(existsSync(a.dir), false);
  });
}

test('a damaged branch file is not written over by an engineer that had left the branch', async (t) => {
  const w = world(t);
  const a = await work(w);
  sh(a.dir, 'checkout', '-q', '--detach', 'origin/main');
  markBuilding(w.home, w.project, 'N-1', 1);
  writeFileSync(a.file, '');

  const log: string[] = [];
  await assert.rejects(discardAttempt(w.home, w.project, 'N-1', 1, 1000, (text) => log.push(text)), unreadable(`refs/heads/${a.branch}`));
  assert.equal(readFileSync(a.file, 'utf8'), '');
  assert.equal(readFileSync(join(a.dir, 'open.txt'), 'utf8'), 'open');
  assert.match(log.join(''), /the uncommitted work could not be kept/);
});

test('an attempt whose branch really is gone is removed and keeps nothing', async (t) => {
  const w = world(t);
  const a = await work(w);
  sh(w.repo, 'update-ref', '-d', `refs/heads/${a.branch}`);
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 1000), null);
  assert.equal(existsSync(a.dir), false);
});

test('an empty folder where the branch file was is no branch', async (t) => {
  const w = world(t);
  const a = await work(w);
  sh(w.repo, 'update-ref', '-d', `refs/heads/${a.branch}`);
  mkdirSync(a.file, { recursive: true });
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 1000), null);
  assert.equal(existsSync(a.dir), false);
});

test('a branch that is only in packed-refs is found and kept', async (t) => {
  const w = world(t);
  const a = await work(w);
  sh(w.repo, 'pack-refs', '--all');
  assert.equal(existsSync(a.file), false, 'no file of its own');
  const kept = await discardAttempt(w.home, w.project, 'N-1', 1, 1000);
  assert.equal(kept, 'refs/attempts/N-1/1000');
  assert.equal(sh(w.repo, 'rev-parse', kept!), a.sha);
  assert.equal(existsSync(a.dir), false);
});

/** Attempt 1 kept its work; attempt 2 has its new worktree. */
async function second(w: ReturnType<typeof world>) {
  await work(w);
  await discardAttempt(w.home, w.project, 'N-1', 1, 1000);
  const wt = await createWorktree(w.home, w.project, 'N-1', 2);
  const log: string[] = [];
  return {
    ...wt, log, file: join(w.repo, '.git', 'refs', 'unfinished', 'N-1', 'a1'),
    resume: () => resumeWork(w.home, w.project, 'N-1', 2, 2000, (text) => log.push(text)),
    untouched: () => {
      assert.equal(sh(wt.dir, 'status', '--porcelain'), '');
      assert.equal(sh(wt.dir, 'rev-parse', 'HEAD'), wt.baseSha);
    },
  };
}

for (const [how, text] of Object.entries(damage)) {
  test(`kept work whose name is ${how}: the attempt starts clean, and the log does not say that nothing is kept`, async (t) => {
    const w = world(t);
    const b = await second(w);
    const before = readFileSync(b.file);
    writeFileSync(b.file, text);

    assert.equal(await b.resume(), false);
    b.untouched();
    assert.equal(b.log.length, 1);
    assert.match(b.log[0], /^git could not read whether the last attempt left unfinished work \(git rev-parse failed: refs\/unfinished\/N-1\/a1 is there but cannot be read.*\), so this attempt starts clean\n$/);
    assert.equal(b.log[0].trimEnd().split(/[\r\n]/).length, 1);
    assert.doesNotMatch(b.log[0], /is kept on this machine/);

    writeFileSync(b.file, before);
    assert.equal(await b.resume(), true, 'and goes on once git can read it');
    assert.equal(readFileSync(join(b.dir, 'done.txt'), 'utf8'), 'done');
  });
}

test('a clone git cannot read is also no answer about kept work, on one line', async (t) => {
  const w = world(t);
  const b = await second(w);
  const config = join(w.repo, '.git', 'config');
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, `${readFileSync(config, 'utf8')}[broken\n`);
  assert.equal(await b.resume(), false);
  assert.equal(b.log.length, 1);
  assert.match(b.log[0], /^git could not read whether the last attempt left unfinished work \(git rev-parse failed: fatal: .*\), so this attempt starts clean\n$/);
});

test('with no kept work at all the log says that none is kept', async (t) => {
  const w = world(t);
  const b = await second(w);
  sh(w.repo, 'update-ref', '-d', 'refs/unfinished/N-1/a1');
  assert.equal(await b.resume(), false);
  b.untouched();
  assert.deepEqual(b.log, ['no unfinished work of the last attempt is kept on this machine, so this attempt starts clean\n']);
});
