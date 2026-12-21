import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHome, createWorktree, discardAttempt, mergeMarkRef } from '../runner/git.ts';
import { runMerge, type JobEnv } from '../runner/jobs.ts';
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
  const env = { home, now: () => Date.now(), log: () => {} } as unknown as JobEnv;
  const markers = () => sh(home.repoDir(project), 'for-each-ref', 'refs/merging');
  return { remote, home, project, payload, attempt, env, markers, close() { remote.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('a merge that ends in a conflict leaves no marker in the clone', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('README.md', 'mine\n');
  pushCommit(w.remote.remote, { 'README.md': 'theirs\n' }, 'edit the same file');
  const r = await runMerge(w.env, w.payload(head));
  assert.equal(r.outcome, 'conflict');
  assert.equal(w.markers(), '');
});

test('a merge that pushes leaves no marker either', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  const r = await runMerge(w.env, w.payload(head));
  assert.equal(r.outcome, 'merged');
  assert.equal(w.markers(), '');
});

test('discarding an attempt removes a marker set by hand and still keeps its commits', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  const repo = w.home.repoDir(w.project);
  sh(repo, 'update-ref', mergeMarkRef('N-1', 1), head);
  assert.match(w.markers(), /refs\/merging\/loop\/N-1-a1/);
  const kept = await discardAttempt(w.home, w.project, 'N-1', 1, 1000);
  assert.equal(kept, 'refs/attempts/N-1/1000');
  assert.equal(sh(repo, 'rev-parse', kept!), head);
  assert.equal(w.markers(), '');
  assert.equal(await discardAttempt(w.home, w.project, 'N-1', 1, 2000), null, 'nothing left to keep, nothing to delete: harmless');
});

test('a retry after the discard rebuilds the worktree from the commit and merges normally', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('README.md', 'mine\n');
  const theirs = pushCommit(w.remote.remote, { 'README.md': 'theirs\n' }, 'edit the same file');
  assert.equal((await runMerge(w.env, w.payload(head))).outcome, 'conflict');
  // The main line is fixed (the same change is now compatible), and the discarded attempt is brought back from its kept commits.
  const repo = w.home.repoDir(w.project);
  const kept = sh(repo, 'for-each-ref', '--format=%(refname)', 'refs/attempts').split('\n')[0];
  assert.equal(sh(repo, 'rev-parse', kept), head);
  sh(repo, 'branch', 'loop/N-1-a1', head);
  sh(w.remote.remote, 'update-ref', 'refs/heads/main', w.remote.seed);
  assert.notEqual(theirs, w.remote.seed);
  const r = await mergeAttempt(w.home, w.payload(head));
  assert.equal(r.outcome, 'merged', JSON.stringify(r));
  assert.equal(remoteMain(w.remote.remote), head);
  assert.equal(w.markers(), '');
});
