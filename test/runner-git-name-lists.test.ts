// Lists of file names from git: every name exactly as it is, and never a part of a list taken for the whole.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { MergedTask } from '../runner/bisect.ts';
import { GitError, RunnerHome, changedFiles, createWorktree, ensureClone, gitList } from '../runner/git.ts';
import { installPackages } from '../runner/install.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** Commits `files` in the repository at `dir` and returns the commit. */
function commit(dir: string, files: Record<string, string>): string {
  write(dir, files);
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '--allow-empty', '-m', 'work');
  return sh(dir, 'rev-parse', 'HEAD');
}

function repository(t: TestContext): { dir: string; base: string } {
  const dir = tempDir('vibmngr-names-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  sh(dir, 'init', '-q', '-b', 'main');
  return { dir, base: commit(dir, {}) };
}

function project(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  return { remote, home, ref: { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' } };
}

const ODD = [' first.txt', 'café.txt', 'tab\there.txt', 'line\nbreak.txt'];

test('changed files come with their exact names', async (t) => {
  const { dir, base } = repository(t);
  const head = commit(dir, Object.fromEntries(ODD.map((name) => [name, 'x\n'])));
  assert.deepEqual((await changedFiles(dir, base, head)).sort(), [...ODD].sort());
});

test('a name that begins with a space keeps it when it is the only one', async (t) => {
  const { dir, base } = repository(t);
  const head = commit(dir, { ' first.txt': 'x\n' });
  assert.deepEqual(await changedFiles(dir, base, head), [' first.txt']);
});

test('a list longer than the limit is refused, and one that just fits is whole', async (t) => {
  const { dir } = repository(t);
  commit(dir, { ' a.txt': 'x\n', 'b.txt': 'x\n', 'c.txt': 'x\n' });
  const args = ['ls-files', '-z'];
  const length = ' a.txt\0b.txt\0c.txt\0'.length;
  assert.deepEqual(await gitList(dir, args, { maxBytes: length }), [' a.txt', 'b.txt', 'c.txt']);
  for (const maxBytes of [length - 1, 3]) {
    await assert.rejects(gitList(dir, args, { maxBytes }), (e) => e instanceof GitError && e.message === 'there are too many files to list');
  }
});

test('a rebase that clashes reports the exact names and logs them readable on one line', async (t) => {
  const w = project(t);
  const names = ['a b.txt', 'café.txt'];
  const wt = await createWorktree(w.home, w.ref, 'N-1', 1);
  const head = commit(wt.dir, Object.fromEntries(names.map((name) => [name, 'mine\n'])));
  pushCommit(w.remote.remote, Object.fromEntries(names.map((name) => [name, 'theirs\n'])), 'the same files');
  let log = '';
  const r = await mergeAttempt(w.home, {
    kind: 'merge', head_sha: head, project_stage: 'development', project: { ...w.ref, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  }, (text) => { log += text; });
  assert.equal(r.outcome, 'conflict', r.detail);
  assert.deepEqual(r.files, names);
  assert.ok(log.includes('conflict in a b.txt, café.txt\n'), log);
});

test('a revert that clashes names the file readable in the recorded step', async (t) => {
  const w = project(t);
  const green = pushCommit(w.remote.remote, { v: 'ok\n', 'café.txt': 'one\n' }, 'base');
  const repo = await ensureClone(w.home, w.ref);
  const merged: MergedTask[] = [];
  for (const [taskId, files] of [['L-1', { v: 'broken\n', 'café.txt': 'two\n' }], ['L-2', { 'café.txt': 'three\n' }]] as const) {
    const from = remoteMain(w.remote.remote);
    merged.push({ taskId, from, sha: pushCommit(w.remote.remote, files, `${taskId} work`) });
  }
  const workDir = tempDir('vibmngr-bisect-test-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const r = await bisectAndRevert({
    repo, mainBranch: 'main', green, red: merged.at(-1)!.sha, merged, workDir,
    suite: async (dir) => (readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? { outcome: 'passed' } : { outcome: 'failed', failed: { cmd: 'check', exit: 1, output_tail: '' } }),
  });
  const last = r.outcomes.at(-1)!;
  assert.equal(last.code, 'revert_conflict', last.tech);
  assert.match(last.tech, /conflicts in café\.txt$/);
});

test('a package file in a folder whose name begins with a space installs the packages again', async (t) => {
  const w = project(t);
  pushCommit(w.remote.remote, { ' lib/package.json': '{"name":"one"}\n' }, 'packages');
  const wt = await createWorktree(w.home, w.ref, 'N-1', 1);
  const runs = join(w.home.root, 'runs');
  let log = '';
  const env = { home: w.home, sandbox: { platform: 'darwin' as const }, log: (text: string) => { log += text; } };
  const install = { cmd: `cat ' lib/package.json' >> '${runs}'`, timeout_s: 60 };
  assert.equal(await installPackages(env, wt.dir, 'main', install), null, log);
  commit(wt.dir, { ' lib/package.json': '{"name":"two"}\n' });
  assert.equal(await installPackages(env, wt.dir, 'main', install), null, log);
  assert.equal(readFileSync(runs, 'utf8'), '{"name":"one"}\n{"name":"two"}\n');
  assert.ok(log.includes('adds or changes packages ( lib/package.json)'), log);
});
