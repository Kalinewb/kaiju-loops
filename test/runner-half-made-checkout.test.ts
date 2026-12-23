// Recovery: a runner or git stopped while an attempt's folder was made leaves `.git` and only some of the files, with the
// record still locked. The next job of the attempt must get a whole folder, and never lose what is in a finished one.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree, ensureWorktree, openFolders } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

/** A runner's folder with attempt 1 of a task, which has a commit of its own that adds work.txt. */
async function machine(t: TestContext, o: { remoteFiles?: Record<string, string>; linked?: boolean } = {}) {
  const remote = makeRemote();
  const scratch = tempDir('vibmngr-runner-home-');
  t.after(() => { remote.close(); openFolders(scratch); rmSync(scratch, { recursive: true, force: true }); });
  if (o.remoteFiles) pushCommit(remote.remote, o.remoteFiles, 'More files');
  // git records real paths; a home that is reached through a link has other ones.
  let root = scratch;
  if (o.linked) {
    mkdirSync(join(scratch, 'real'));
    symlinkSync(join(scratch, 'real'), root = join(scratch, 'link'));
  }
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const { dir, branch, baseSha } = await createWorktree(home, project, 'N-1', 1);
  writeFileSync(join(dir, 'work.txt'), 'done\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'The attempt');
  const head = sh(dir, 'rev-parse', 'HEAD');
  const repo = home.repoDir(project);
  // headSha is the main line here, to show that the branch is taken as it is.
  const ensure = () => ensureWorktree(home, project, 'N-1', 1, remote.seed);
  const list = () => sh(repo, 'worktree', 'list', '--porcelain');
  return { remote, root, home, project, repo, dir, branch, baseSha, head, ensure, list };
}

/** Leaves the record as `git worktree add` has it while it works. */
const lock = (repo: string, dir: string, reason = 'initializing') => sh(repo, 'worktree', 'lock', '--reason', reason, dir);

async function assertMadeAnew(w: Awaited<ReturnType<typeof machine>>) {
  const again = await w.ensure();
  assert.equal(again.dir, w.dir);
  assert.equal(readFileSync(join(w.dir, 'work.txt'), 'utf8'), 'done\n');
  assert.equal(sh(w.dir, 'rev-parse', 'HEAD'), w.head);
  assert.equal(sh(w.repo, 'rev-parse', w.branch), w.head);
  assert.equal(sh(w.dir, 'status', '--porcelain'), '');
  assert.doesNotMatch(w.list(), /^locked/m);
}

for (const linked of [false, true]) {
  test(`a half-made folder is made anew from the attempt's branch${linked ? ', also when the home is reached through a link' : ''}`, async (t) => {
    const w = await machine(t, { linked });
    lock(w.repo, w.dir);
    rmSync(join(w.dir, 'work.txt'));
    await assertMadeAnew(w);
  });
}

for (const what of ['its .git file', 'the folder'] as const) {
  test(`a locked record without ${what} does not stop the folder from being made anew`, async (t) => {
    const w = await machine(t);
    lock(w.repo, w.dir);
    rmSync(what === 'the folder' ? w.dir : join(w.dir, '.git'), { recursive: true, force: true });
    await assertMadeAnew(w);
  });
}

test('a folder that git was killed while making again is whole the next time', { skip: process.platform === 'win32' && 'needs process groups' }, async (t) => {
  const w = await machine(t, { remoteFiles: { '.gitattributes': 'README.md filter=cut\n', 'z.txt': 'last\n' } });
  rmSync(w.dir, { recursive: true, force: true });
  // git is started in a process group of its own; the filter stops all of it, so that git cannot tidy up.
  sh(w.repo, 'config', 'filter.cut.smudge', 'kill -9 0');
  await assert.rejects(w.ensure());
  assert.equal(existsSync(join(w.dir, '.git')), true);
  assert.equal(existsSync(join(w.dir, 'z.txt')), false);
  assert.match(w.list(), /^locked initializing$/m);

  sh(w.repo, 'config', '--unset', 'filter.cut.smudge');
  await assertMadeAnew(w);
  assert.equal(readFileSync(join(w.dir, 'z.txt'), 'utf8'), 'last\n');
});

test('the tests of a change run on a whole folder after its making was cut off', async (t) => {
  const w = await machine(t);
  lock(w.repo, w.dir);
  rmSync(join(w.dir, 'work.txt'));
  const result = await runChecksJob({
    home: w.home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now,
    sandbox: { available: () => false, allowUnsandboxed: true },
  }, {
    kind: 'checks', project: w.project, attempt: { id: 'a1', n: 1, branch: w.branch }, base_sha: w.baseSha, head_sha: w.head, timeout_s: 20,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [{ cmd: 'test -f work.txt', expect: 'exit0' }], files: [], allow_test_edits: false },
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  assert.deepEqual(result, { outcome: 'passed' });
});

for (const reason of [null, 'on a drive that is not plugged in', 'initializing later']) {
  test(`a folder ${reason ? `locked with '${reason}'` : 'without a lock'} is given back with everything in it`, async (t) => {
    const w = await machine(t);
    if (reason) lock(w.repo, w.dir, reason);
    writeFileSync(join(w.dir, 'mine.txt'), 'not committed\n');
    rmSync(join(w.dir, 'work.txt'));
    await w.ensure();
    assert.equal(readFileSync(join(w.dir, 'mine.txt'), 'utf8'), 'not committed\n');
    assert.equal(existsSync(join(w.dir, 'work.txt')), false);
    if (reason) assert.ok(w.list().split('\n').includes(`locked ${reason}`), w.list());
  });
}

test('a half-made folder with a read-only folder in it is made anew', { skip: process.getuid?.() === 0 && 'root removes from a read-only folder' }, async (t) => {
  const w = await machine(t);
  lock(w.repo, w.dir);
  rmSync(join(w.dir, 'work.txt'));
  mkdirSync(join(w.dir, 'kept'));
  writeFileSync(join(w.dir, 'kept', 'f'), 'x\n');
  chmodSync(join(w.dir, 'kept'), 0o555);
  await assertMadeAnew(w);
  assert.equal(existsSync(join(w.dir, 'kept')), false);
});
