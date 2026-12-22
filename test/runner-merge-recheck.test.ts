// When the main line moved over files near an attempt's, the merge runs the task's checks on the combined result.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runChecks } from '../runner/checks.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { CheckSpec, MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';
import { unsandboxed } from './helpers/checks.ts';

/** Passes while at most one of the two files is there: each change is fine alone, the two together are not. */
const NOT_BOTH = '! { test -f src/mine.txt && test -f src/theirs.txt; }';
const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

function world() {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const payload = (head: string, checks: CheckSpec[]): MergePayload => ({
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  });
  const attempt = async (files: Record<string, string>) => {
    const wt = await createWorktree(home, project, 'N-1', 1);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(wt.dir, path)), { recursive: true });
      writeFileSync(join(wt.dir, path), text);
    }
    sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'the attempt');
    return { wt, head: sh(wt.dir, 'rev-parse', 'HEAD') };
  };
  const merge = async (head: string, checks: CheckSpec[]) => {
    let log = '';
    const result = await mergeAttempt(home, payload(head, checks), (t) => { log += t; }, unsandboxed);
    return { result, log };
  };
  return { remote, home, project, root, attempt, merge, close() { remote.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('a check that passes on the branch alone but fails with a newer nearby commit leaves the main line untouched', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
  assert.equal((await runChecks([exit0(NOT_BOTH)], { cwd: wt.dir, sandbox: unsandboxed, timeoutS: 60 })).result.outcome, 'passed', 'alone it passes');
  const theirs = pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const { result, log } = await w.merge(head, [exit0('echo from-the-check'), exit0(NOT_BOTH)]);
  assert.equal(result.outcome, 'conflict');
  assert.deepEqual(result.files, ['src/theirs.txt']);
  assert.equal(result.base, 'origin/main');
  assert.ok(result.detail!.includes(NOT_BOTH), result.detail);
  assert.equal(remoteMain(w.remote.remote), theirs, 'nothing was pushed');
  assert.match(log, /^from-the-check$/m, 'what the checks printed is in the job log');
});

test('a recheck that passes merges the rebased commit', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
  const theirs = pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const { result, log } = await w.merge(head, [exit0('test -f src/mine.txt && test -f src/theirs.txt && echo both-there')]);
  assert.equal(result.outcome, 'merged', log);
  assert.match(log, /^both-there$/m);
  assert.equal(remoteMain(w.remote.remote), result.sha);
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), theirs);
});

test('a change in another folder, a main line that has not moved, or no checks: nothing is run', async (t) => {
  for (const [name, newer, checks] of [
    ['another folder', { 'docs/note.txt': 'note\n' }, [exit0('false')]],
    ['not moved', null, [exit0('false')]],
    ['no checks', { 'src/theirs.txt': 'theirs\n' }, []],
  ] as const) {
    const w = world(); t.after(w.close);
    const { head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
    if (newer) pushCommit(w.remote.remote, newer, 'newer work');
    const { result, log } = await w.merge(head, [...checks]);
    assert.equal(result.outcome, 'merged', name);
    assert.doesNotMatch(log, /^\$ /m, name);
    assert.equal(remoteMain(w.remote.remote), result.sha, name);
  }
});

test('a check that cannot run pushes nothing and says why', async (t) => {
  for (const spec of [exit0('kill -KILL $$'), { cmd: 'true', expect: 'something else' }]) {
    const w = world(); t.after(w.close);
    const { head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
    const theirs = pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
    const { result } = await w.merge(head, [spec]);
    assert.equal(result.outcome, 'error', spec.cmd);
    assert.ok(result.detail!.includes(`"${spec.cmd}"`), result.detail);
    assert.equal(remoteMain(w.remote.remote), theirs, 'nothing was pushed');
  }
});

test('a file moved out of the folder counts as nearby, and unusual names are read as they are', async (t) => {
  const w = world(); t.after(w.close);
  pushCommit(w.remote.remote, { 'källa/old.txt': 'old\n', 'källa/stays.txt': 'stays\n' }, 'a file to move');
  const { head } = await w.attempt({ 'källa/mine.txt': 'mine\n' });
  const other = tempDir('vibmngr-work-'); t.after(() => rmSync(other, { recursive: true, force: true }));
  sh(other, 'clone', '-q', w.remote.remote, '.');
  mkdirSync(join(other, 'lib'));
  sh(other, 'mv', 'källa/old.txt', 'lib/old.txt'); sh(other, 'commit', '-q', '-m', 'move it'); sh(other, 'push', '-q', 'origin', 'HEAD:main');
  const { result } = await w.merge(head, [exit0('false')]);
  assert.equal(result.outcome, 'conflict');
  assert.deepEqual(result.files, ['källa/old.txt']);
});

/** Puts `first` and then `second` on the main line, and takes `second` off again until a check puts it back. */
function held(remote: string, first: Record<string, string>, second: Record<string, string>) {
  const one = pushCommit(remote, first, 'first newer work');
  const two = pushCommit(remote, second, 'second newer work');
  sh(remote, 'update-ref', 'refs/heads/later', two);
  sh(remote, 'update-ref', 'refs/heads/main', one);
  return { one, two, move: `git --git-dir='${remote}' update-ref refs/heads/main ${two}` };
}

test('a refused push: the next try rebases over files the checks left, checks again, and pushes only what it tested', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
  const newer = held(w.remote.remote, { 'src/one.txt': '1\n' }, { 'src/two.txt': '2\n' });
  writeFileSync(join(wt.dir, 'README.md'), 'left by the first test run\n');
  const seen = join(w.root, 'tested');
  // Each run records the commit it judges, leaves files (one of them in the way of the newer work) and commits;
  // the first run also moves the main line, so its push is refused.
  const check = exit0(`git rev-parse HEAD >> '${seen}' && echo junk > README.md && git commit -qam junk && echo junk > src/two.txt.new && { test -f src/two.txt || echo junk > src/two.txt; } && ${newer.move}`);
  const { result, log } = await w.merge(head, [check]);
  assert.equal(result.outcome, 'merged', log);
  const tested = readFileSync(seen, 'utf8').trim().split('\n');
  assert.equal(tested.length, 2, 'checked once per try');
  assert.equal(result.sha, tested[1]);
  assert.equal(remoteMain(w.remote.remote), tested[1], 'the commit a check made was not pushed');
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), newer.two);
  assert.equal(sh(w.remote.remote, 'show', 'refs/heads/main:README.md'), '# Project');
});

test('a refused push: the next try is checked against the newer work, and a failure there pushes nothing', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
  // The first newer commit is in another folder, so only the second makes the checks run.
  const newer = held(w.remote.remote, { 'docs/one.txt': '1\n' }, { 'src/theirs.txt': '2\n' });
  writeFileSync(join(w.remote.remote, 'hooks', 'pre-receive'), `#!/bin/sh\nif [ ! -f moved ]; then\n  touch moved\n  env -u GIT_QUARANTINE_PATH ${newer.move}\n  exit 1\nfi\n`, { mode: 0o755 });
  const { result, log } = await w.merge(head, [exit0(NOT_BOTH)]);
  assert.equal(result.outcome, 'conflict', log);
  assert.deepEqual(result.files, ['src/theirs.txt']);
  assert.equal(remoteMain(w.remote.remote), newer.two);
});

test('merging again after a rebased push says merged without running the checks', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
  pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const first = await w.merge(head, [exit0('true')]);
  assert.equal(first.result.outcome, 'merged');
  const again = await w.merge(head, [exit0('false')]);
  assert.deepEqual(again.result, first.result);
  assert.equal(remoteMain(w.remote.remote), first.result.sha);
});

test('other tasks still get their files while the checks of a merge run', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
  pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const started = join(w.root, 'started'), go = join(w.root, 'go');
  const merging = w.merge(head, [exit0(`touch '${started}'; for i in $(seq 200); do test -f '${go}' && exit 0; sleep 0.1; done; exit 1`)]);
  for (let i = 0; !existsSync(started); i++) {
    assert.ok(i < 1000, 'the check never started');
    await new Promise((r) => setTimeout(r, 20));
  }
  await createWorktree(w.home, w.project, 'N-2', 1);
  writeFileSync(go, '');
  assert.equal((await merging).result.outcome, 'merged', 'the worktree was made while the check was still waiting');
});
