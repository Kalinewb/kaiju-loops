import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

function world() {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const payload = (head: string, n = 1): MergePayload => ({
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n, branch: `loop/N-1-a${n}` },
  });
  const attempt = async (file: string, text: string, n = 1) => {
    const wt = await createWorktree(home, project, 'N-1', n);
    writeFileSync(join(wt.dir, file), text); sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', `edit ${file}`);
    return { wt, head: sh(wt.dir, 'rev-parse', 'HEAD') };
  };
  return { remote, home, project, root, payload, attempt, close() { remote.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('the main line has not moved: the commit is pushed as it is (a fast-forward), and the worktree goes', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.attempt('built.txt', 'built\n');
  const r = await mergeAttempt(w.home, w.payload(head));
  assert.deepEqual(r, { outcome: 'merged', sha: head });
  assert.equal(remoteMain(w.remote.remote), head);
  assert.equal(existsSync(wt.dir), false);
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), w.remote.seed, 'one commit on top of the seed: nothing was rewritten');
});

test('the main line moved: the attempt is rebased on it, then pushed; the new commit is the answer', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  const moved = pushCommit(w.remote.remote, { 'other.txt': 'other\n' }, 'someone else');
  const r = await mergeAttempt(w.home, w.payload(head));
  assert.equal(r.outcome, 'merged');
  assert.notEqual(r.sha, head, 'the commit was rebased, so it has a new id');
  assert.equal(remoteMain(w.remote.remote), r.sha);
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), moved);
  assert.equal(sh(w.remote.remote, 'show', 'refs/heads/main:built.txt'), 'built');
  assert.equal(sh(w.remote.remote, 'show', 'refs/heads/main:other.txt'), 'other');
});

test('a conflict is reported as a conflict, with the files, and the main line is untouched', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('README.md', 'mine\n');
  const theirs = pushCommit(w.remote.remote, { 'README.md': 'theirs\n' }, 'edit the same file');
  const r = await mergeAttempt(w.home, w.payload(head));
  assert.equal(r.outcome, 'conflict'); assert.deepEqual(r.files, ['README.md']); assert.equal(r.base, 'origin/main');
  assert.equal(remoteMain(w.remote.remote), theirs, 'nothing was pushed');
  assert.equal(sh(join(w.root, 'worktrees', 'N', 'N-1-a1'), 'status', '--porcelain'), '', 'the half-done rebase was undone');
});

test('merging again after it was done (a crash after the push) says merged and changes nothing', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  assert.equal((await mergeAttempt(w.home, w.payload(head))).outcome, 'merged');
  const tip = remoteMain(w.remote.remote);
  const again = await mergeAttempt(w.home, w.payload(head));
  assert.deepEqual(again, { outcome: 'merged', sha: head });
  assert.equal(remoteMain(w.remote.remote), tip);
});

test('a push that is refused is an error, not a merge', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  // A hook that refuses every push makes the remote say no.
  writeFileSync(join(w.remote.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho no >&2\nexit 1\n', { mode: 0o755 });
  const r = await mergeAttempt(w.home, w.payload(head));
  assert.equal(r.outcome, 'error'); assert.match(r.detail!, /refused 3 times/);
  assert.equal(remoteMain(w.remote.remote), w.remote.seed);
});

test('a project that cannot be cloned is an error with the reason', async (t) => {
  const w = world(); t.after(w.close);
  const p = w.payload('abc1234'); p.project.repo_url = join(w.root, 'nowhere.git');
  const r = await mergeAttempt(w.home, p);
  assert.equal(r.outcome, 'error'); assert.ok(r.detail);
});

test('the commit is read from the files, never forced: the main line only ever moves forward', async (t) => {
  const w = world(); t.after(w.close);
  const a = await w.attempt('a.txt', 'a\n', 1);
  const b = await w.attempt('b.txt', 'b\n', 2);
  assert.equal((await mergeAttempt(w.home, w.payload(a.head, 1))).outcome, 'merged');
  const second = await mergeAttempt(w.home, w.payload(b.head, 2));
  assert.equal(second.outcome, 'merged');
  assert.equal(sh(w.remote.remote, 'rev-list', '--count', 'refs/heads/main'), '3');
  assert.equal(readFileSync(join(w.remote.root, 'remote.git', 'HEAD'), 'utf8').trim(), 'ref: refs/heads/main');
});
