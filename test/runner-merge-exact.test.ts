// A merge puts on the main line only the commit that was built (or that commit rebased), never one added afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { CheckSpec, MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';
import { unsandboxed } from './helpers/checks.ts';

const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

function world() {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const payload = (head: string, checks: CheckSpec[]): MergePayload => ({
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  });
  const commit = (dir: string, path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', `add ${path}`);
    return sh(dir, 'rev-parse', 'HEAD');
  };
  const build = async () => {
    const wt = await createWorktree(home, project, 'N-1', 1);
    return { wt, head: commit(wt.dir, 'src/mine.txt', 'mine\n') };
  };
  const merge = (head: string, checks: CheckSpec[] = [], log?: (t: string) => void) => mergeAttempt(home, payload(head, checks), log, unsandboxed);
  const onMain = () => sh(remote.remote, 'ls-tree', '-r', '--name-only', 'refs/heads/main').split('\n');
  const newer = () => pushCommit(remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const refuseAll = join(remote.remote, 'hooks', 'pre-receive');
  return {
    remote, commit, build, merge, onMain, newer,
    refusePushes: () => writeFileSync(refuseAll, '#!/bin/sh\nexit 1\n', { mode: 0o755 }),
    allowPushes: () => rmSync(refuseAll),
    close() { remote.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test('a commit added after the build reaches nothing: the answer is an error that names both commits', async (t) => {
  for (const moved of [false, true]) {
    const w = world(); t.after(w.close);
    const { wt, head } = await w.build();
    const extra = w.commit(wt.dir, 'src/extra.txt', 'never reviewed\n');
    const tip = moved ? w.newer() : w.remote.seed;
    let log = '';
    const r = await w.merge(head, [exit0('true')], (x) => { log += x; });
    assert.equal(r.outcome, 'error');
    assert.ok(r.detail!.includes(extra.slice(0, 12)) && r.detail!.includes(head.slice(0, 12)), r.detail);
    assert.ok(log.includes(r.detail!), log);
    assert.equal(remoteMain(w.remote.remote), tip, 'nothing was pushed');
    assert.equal(sh(wt.dir, 'rev-parse', 'HEAD'), extra, 'the files are left as they were found');
    assert.equal((await w.merge(head)).outcome, 'error', 'asking again changes nothing');
    assert.equal(remoteMain(w.remote.remote), tip);
  }
});

test('files that were moved back behind the built commit are refused too', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.build();
  sh(wt.dir, 'reset', '--hard', '-q', 'HEAD^');
  assert.equal((await w.merge(head)).outcome, 'error');
  assert.equal(remoteMain(w.remote.remote), w.remote.seed);
});

test('an unchanged attempt merges as it is, and one that needs a rebase still merges', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.build();
  assert.deepEqual(await w.merge(head), { outcome: 'merged', sha: head });
  assert.equal(remoteMain(w.remote.remote), head);

  const other = world(); t.after(other.close);
  const built = await other.build();
  const tip = other.newer();
  const r = await other.merge(built.head);
  assert.equal(r.outcome, 'merged', r.detail);
  assert.equal(remoteMain(other.remote.remote), r.sha);
  assert.equal(sh(other.remote.remote, 'rev-parse', 'refs/heads/main^'), tip);
});

test('a commit that is already on the main line is still answered as merged', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.build();
  sh(wt.dir, 'push', '-q', 'origin', `${head}:main`);
  w.commit(wt.dir, 'src/extra.txt', 'late\n');
  assert.deepEqual(await w.merge(head), { outcome: 'merged', sha: head });
  assert.equal(remoteMain(w.remote.remote), head);
});

test('a commit made by a command of the recheck is not pushed, and the next command does not see it', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.build();
  const tip = w.newer();
  const commits = exit0('echo fix > src/fix.txt && git add src/fix.txt && git commit -qm fix');
  const needsIt = await w.merge(head, [commits, exit0('test -f src/fix.txt')]);
  assert.equal(needsIt.outcome, 'conflict', needsIt.detail);
  assert.equal(remoteMain(w.remote.remote), tip, 'a pass that leans on the new commit does not count');

  const other = world(); t.after(other.close);
  const built = await other.build();
  const newer = other.newer();
  const r = await other.merge(built.head, [commits]);
  assert.equal(r.outcome, 'merged', r.detail);
  assert.equal(remoteMain(other.remote.remote), r.sha);
  assert.equal(sh(other.remote.remote, 'rev-parse', 'refs/heads/main^'), newer);
  assert.equal(other.onMain().includes('src/fix.txt'), false);
});

test('a merge run again after its own rebase carries on', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.build();
  const tip = w.newer();
  w.refusePushes();
  assert.equal((await w.merge(head)).outcome, 'error');
  assert.notEqual(sh(wt.dir, 'rev-parse', 'HEAD'), head, 'the files were left rebased');
  w.allowPushes();
  const r = await w.merge(head);
  assert.equal(r.outcome, 'merged', r.detail);
  assert.equal(remoteMain(w.remote.remote), r.sha);
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), tip);
  assert.equal(existsSync(wt.dir), false);
});

test('a merge interrupted after it pushed a rebased commit is answered as merged', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.build();
  w.newer();
  w.refusePushes();
  assert.equal((await w.merge(head)).outcome, 'error');
  w.allowPushes();
  // What the interrupted run would have done next.
  sh(wt.dir, 'push', '-q', 'origin', 'HEAD:main');
  const pushed = remoteMain(w.remote.remote);
  assert.deepEqual(await w.merge(head), { outcome: 'merged', sha: pushed });
  assert.equal(remoteMain(w.remote.remote), pushed);
});

test('a merge stopped in the middle of its rebase is finished, not reported as a conflict', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head } = await w.build();
  w.newer();
  w.refusePushes();
  assert.equal((await w.merge(head)).outcome, 'error');
  w.allowPushes();
  const tip = pushCommit(w.remote.remote, { 'src/later.txt': 'later\n' }, 'work pushed after that');
  // What a runner that was stopped during the next rebase leaves behind.
  sh(wt.dir, 'fetch', '-q', 'origin', 'main');
  assert.throws(() => sh(wt.dir, 'rebase', '--exec', 'false', 'FETCH_HEAD'));
  assert.ok(existsSync(resolve(wt.dir, sh(wt.dir, 'rev-parse', '--git-path', 'rebase-merge'))), 'a rebase is left in progress');
  const r = await w.merge(head);
  assert.equal(r.outcome, 'merged', r.detail);
  assert.equal(remoteMain(w.remote.remote), r.sha);
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), tip);
});
