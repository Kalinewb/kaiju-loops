// An empty or garbled kept ref in the project's clone, as a disk fault leaves it. git leaves such a ref out of its
// lists, but the work it named is not gone: its other name must stay, nobody may say that nothing is kept, and a damaged
// branch file must not be taken for a missing one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitError, KEEP_ATTEMPTS_MS, RunnerHome, createWorktree, discardAttempt, ensureWorktree, pruneAttemptRefs, resumeWork } from '../runner/git.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

const NOW = 10 * KEEP_ATTEMPTS_MS;

function world(t: { after(fn: () => unknown): void }) {
  const remote = makeRemote();
  const root = tempDir('vibmngr-home-');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  return { home, project, repo: home.repoDir(project), seed: remote.seed };
}
type World = ReturnType<typeof world>;

/** Attempt 1 of `task` with one commit of its own. */
async function work(w: World, task = 'N-1') {
  const wt = await createWorktree(w.home, w.project, task, 1);
  writeFileSync(join(wt.dir, 'done.txt'), task);
  sh(wt.dir, 'add', 'done.txt'); sh(wt.dir, 'commit', '-q', '-m', task);
  return { ...wt, sha: sh(wt.dir, 'rev-parse', 'HEAD') };
}

/** Attempt 1 of `task`, discarded at `at`: its work is kept under two names. */
async function kept(w: World, task: string, at: number) {
  const a = await work(w, task);
  const ref = await discardAttempt(w.home, w.project, task, 1, at);
  assert.equal(ref, `refs/attempts/${task}/${at}`);
  return { sha: a.sha, ref: ref!, file: join(w.repo, '.git', ref!), name: `refs/unfinished/${task}/a1` };
}

const names = (w: World) => sh(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/unfinished').split('\n').filter(Boolean);

/** What the console was told while `run` ran. */
async function said(t: { mock: { method: typeof test.mock.method } }, run: () => Promise<unknown>): Promise<string[]> {
  const spy = t.mock.method(console, 'error', () => {});
  try {
    await run();
    return spy.mock.calls.map((call) => call.arguments.join(' '));
  } finally { spy.mock.restore(); }
}

const damage = { emptied: '', garbled: 'not a commit\n\u0000\u0001' };

for (const [how, text] of Object.entries(damage)) {
  test(`a kept ref ${how}: pruning keeps the other name of that work, and prunes the other tasks as before`, async (t) => {
    const w = world(t);
    const damaged = await kept(w, 'N-1', NOW - 1000);
    const lost = await kept(w, 'N-2', NOW - 1000);
    const old = await kept(w, 'N-3', NOW - KEEP_ATTEMPTS_MS - 1);
    sh(w.repo, 'update-ref', '-d', lost.ref);
    writeFileSync(damaged.file, text);

    let gone: string[] = [];
    const lines = await said(t, async () => { gone = await pruneAttemptRefs(w.repo, NOW); });

    assert.deepEqual(gone, [old.ref]);
    assert.deepEqual(names(w), [damaged.name]);
    assert.equal(sh(w.repo, 'rev-parse', damaged.name), damaged.sha);
    assert.equal(readFileSync(damaged.file, 'utf8'), text, 'the damaged file is left as it was found');
    assert.equal(lines.length, 1);
    // git's own warning may follow ours, in words git translates.
    assert.ok(lines[0].startsWith(`the name of the unfinished work of task N-1 stays: git rev-parse failed: ${damaged.ref} is there but cannot be read`), lines[0]);
    assert.doesNotMatch(lines[0], /not a commit|[\r\n\u0000\u0001]/, 'one line, with nothing of what the file holds');
  });

  test(`a kept ref ${how} that is older than 14 days holds no name back`, async (t) => {
    const w = world(t);
    const damaged = await kept(w, 'N-1', NOW - KEEP_ATTEMPTS_MS - 1);
    writeFileSync(damaged.file, text);

    assert.deepEqual(await said(t, () => pruneAttemptRefs(w.repo, NOW)), []);
    assert.deepEqual(names(w), []);
    assert.equal(readFileSync(damaged.file, 'utf8'), text, 'the damaged file is left alone');
  });

  test(`a kept ref ${how}: a shorter kept time given to the pruning counts for it too`, async (t) => {
    const w = world(t);
    const damaged = await kept(w, 'N-1', NOW - 5000);
    writeFileSync(damaged.file, text);

    await said(t, () => pruneAttemptRefs(w.repo, NOW, 5000));
    assert.deepEqual(names(w), [damaged.name], 'just old enough to be kept');
    await said(t, () => pruneAttemptRefs(w.repo, NOW, 4999));
    assert.deepEqual(names(w), []);
  });

  test(`a kept ref ${how}: the next attempt starts clean and is told that git could not read it`, async (t) => {
    const w = world(t);
    const a = await kept(w, 'N-1', NOW - 1000);
    const wt = await createWorktree(w.home, w.project, 'N-1', 2);
    const log: string[] = [];
    const resume = () => resumeWork(w.home, w.project, 'N-1', 2, NOW, (line) => log.push(line));
    const before = readFileSync(a.file);
    writeFileSync(a.file, text);

    assert.equal(await resume(), false);
    assert.equal(sh(wt.dir, 'status', '--porcelain'), '');
    assert.equal(sh(wt.dir, 'rev-parse', 'HEAD'), wt.baseSha);
    assert.equal(log.length, 1);
    assert.ok(log[0].startsWith(`git could not read whether the last attempt left unfinished work (git rev-parse failed: ${a.ref} is there but cannot be read`), log[0]);
    assert.ok(log[0].endsWith('), so this attempt starts clean\n'), log[0]);
    assert.equal(log[0].trimEnd().split(/[\r\n]/).length, 1);
    assert.equal(readFileSync(a.file, 'utf8'), text);

    writeFileSync(a.file, before);
    assert.equal(await resume(), true, 'and goes on once git can read it');
    assert.equal(readFileSync(join(wt.dir, 'done.txt'), 'utf8'), 'N-1');
  });

  test(`a branch file ${how}: the worktree is not made again, and the file is not written over`, async (t) => {
    const w = world(t);
    const a = await work(w);
    const file = join(w.repo, '.git', 'refs', 'heads', a.branch);
    const before = readFileSync(file);
    rmSync(a.dir, { recursive: true, force: true });
    writeFileSync(file, text);

    await assert.rejects(ensureWorktree(w.home, w.project, 'N-1', 1, w.seed), (e: Error) => {
      assert.ok(e instanceof GitError);
      assert.ok(e.message.startsWith(`git rev-parse failed: refs/heads/${a.branch} is there but cannot be read`), e.message);
      return true;
    });
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.equal(existsSync(a.dir), false);

    writeFileSync(file, before);
    const back = await ensureWorktree(w.home, w.project, 'N-1', 1, w.seed);
    assert.equal(sh(back.dir, 'rev-parse', 'HEAD'), a.sha, 'and works once git can read it');
  });
}

test('a worktree whose branch really is gone gets the branch new from the given commit', async (t) => {
  const w = world(t);
  const a = await work(w);
  rmSync(a.dir, { recursive: true, force: true });
  sh(w.repo, 'update-ref', '-d', `refs/heads/${a.branch}`);
  const back = await ensureWorktree(w.home, w.project, 'N-1', 1, w.seed);
  assert.equal(sh(back.dir, 'rev-parse', 'HEAD'), w.seed);
});

test('a worktree whose branch is only in packed-refs is made again from that branch', async (t) => {
  const w = world(t);
  const a = await work(w);
  rmSync(a.dir, { recursive: true, force: true });
  sh(w.repo, 'pack-refs', '--all');
  assert.equal(existsSync(join(w.repo, '.git', 'refs', 'heads', a.branch)), false, 'no file of its own');
  const back = await ensureWorktree(w.home, w.project, 'N-1', 1, w.seed);
  assert.equal(sh(back.dir, 'rev-parse', 'HEAD'), a.sha);
});

test('a leftover lock file or an empty folder among the kept refs changes nothing', async (t) => {
  const w = world(t);
  const a = await kept(w, 'N-1', NOW - 1000);
  sh(w.repo, 'update-ref', '-d', a.ref);
  const folder = join(w.repo, '.git', 'refs', 'attempts', 'N-1');
  // The second name is all digits, as a kept ref's is, but it is a folder.
  mkdirSync(join(folder, String(NOW - 500)), { recursive: true });
  writeFileSync(join(folder, `${NOW - 1000}.lock`), '');
  mkdirSync(join(w.repo, '.git', 'refs', 'attempts', 'N-2'), { recursive: true });
  await createWorktree(w.home, w.project, 'N-1', 2);

  const log: string[] = [];
  assert.equal(await resumeWork(w.home, w.project, 'N-1', 2, NOW, (line) => log.push(line)), false);
  assert.deepEqual(log, ['no unfinished work of the last attempt is kept on this machine, so this attempt starts clean\n']);
  assert.deepEqual(await said(t, () => pruneAttemptRefs(w.repo, NOW)), []);
  assert.deepEqual(names(w), []);
});

test('two names of one task stay with one line, and a task whose kept refs cannot be listed stops no other task', async (t) => {
  const w = world(t);
  const a = await kept(w, 'N-1', NOW - 1000);
  const b = await kept(w, 'N-2', NOW - 1000);
  sh(w.repo, 'update-ref', 'refs/unfinished/N-1/a2', a.sha);
  writeFileSync(a.file, '');
  sh(w.repo, 'update-ref', '-d', b.ref);
  // A folder of kept refs that no list can be made of: a link that leads to itself.
  sh(w.repo, 'update-ref', 'refs/unfinished/N-0/a1', b.sha);
  symlinkSync('N-0', join(w.repo, '.git', 'refs', 'attempts', 'N-0'));

  const lines = await said(t, () => pruneAttemptRefs(w.repo, NOW));
  assert.deepEqual(names(w), ['refs/unfinished/N-0/a1', 'refs/unfinished/N-1/a1', 'refs/unfinished/N-1/a2']);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'the name of the unfinished work of task N-0 stays: refs/attempts/N-0 is there but cannot be read (ELOOP)');
  assert.match(lines[1], /task N-1 stays/);
});
