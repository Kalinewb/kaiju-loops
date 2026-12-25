// A push can reach the main line and still end with an error: the connection drops, or the time limit cuts it off. What
// arrived counts as done, for a merge and for a change taken back out. A pre-push hook in the clone plays the lost
// answer: on the chosen try it pushes the same commit itself and then fails the push that called it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { BisectResult, MergedTask } from '../runner/bisect.ts';
import { RunnerHome, createWorktree, ensureClone } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { ChecksResult, MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

/** A commit on top of the remote's main line that changes no file, made the way somebody else's push would move it. */
const moveLine = (remote: string) =>
  `git --git-dir="${remote}" update-ref refs/heads/main "$(git --git-dir="${remote}" commit-tree 'refs/heads/main^{tree}' -p refs/heads/main -m 'somebody else')"`;

/**
 * Every push from the clone fails. Try number `arrivesOn` reaches the remote first; 0 means none does. `after` is what
 * happens in the remote once a try is over, before the caller can look. Pushing to the address, not to `origin`, leaves
 * the clone's record of the main line as it was, as a lost answer does.
 */
function losePushes(clone: string, arrivesOn: number, after: { arrived?: string; refused?: string } = {}) {
  const hooks = sh(clone, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks');
  const count = join(hooks, 'tries');
  writeFileSync(join(hooks, 'pre-push'), [
    '#!/bin/sh',
    'read local_ref local_sha remote_ref remote_sha',
    `echo x >> "${count}"`,
    `if [ "$(wc -l < "${count}")" -eq ${arrivesOn} ]; then`,
    '  git push -q --no-verify "$2" "$local_sha:$remote_ref" || exit 2',
    `  ${after.arrived ?? ':'}`,
    'else',
    `  ${after.refused ?? ':'}`,
    'fi',
    'echo "the connection was lost" >&2',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  return { tries: () => readFileSync(count, 'utf8').split('\n').filter(Boolean).length };
}

// ---------- a change taken back out ----------

const PASSED: ChecksResult = { outcome: 'passed' };
const FAILED: ChecksResult = { outcome: 'failed', failed: { cmd: 'grep -qx ok v', exit: 1, output_tail: 'v is not ok' } };
const SUBJECT = 'Revert L-2: it broke the tests on main';

/** Three merges, the second of which breaks the suite (the file `v` must read "ok"). */
async function broken(t: TestContext, before: (remote: string, merged: MergedTask[]) => void = () => {}) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-lost-test-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'base');
  const repo = await ensureClone(new RunnerHome(root), { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' });
  const merged: MergedTask[] = [];
  const merge = (taskId: string | null, files: Record<string, string>, message = `${taskId} work`) => {
    const from = remoteMain(remote.remote);
    merged.push({ taskId, from, sha: pushCommit(remote.remote, files, message) });
  };
  before(remote.remote, merged);
  merge('L-1', { a: 'one\n' });
  merge('L-2', { v: 'broken\n' });
  merge('L-3', { b: 'three\n' });
  const red = remoteMain(remote.remote);
  const run = () => bisectAndRevert({
    repo, mainBranch: 'main', green, red, merged: [...merged], workDir: work,
    suite: async (dir) => (readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? PASSED : FAILED),
  });
  const main = () => remoteMain(remote.remote);
  /** How many commits after the red one carry the subject of the product's revert. */
  const reverts = () => sh(remote.remote, 'log', '--format=%s', `${red}..main`).split('\n').filter((s) => s === SUBJECT).length;
  const show = (path: string) => sh(remote.remote, 'show', `refs/heads/main:${path}`);
  return { remote: remote.remote, repo, red, run, main, reverts, show };
}

const codes = (r: BisectResult) => r.outcomes.map((o) => o.code);

test('the first push of a revert arrives and its answer is lost: the change counts as taken out', async (t) => {
  const w = await broken(t);
  const hook = losePushes(w.repo, 1);
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(r.revertSha, w.main());
  assert.equal(hook.tries(), 1, 'nothing is pushed a second time');
  assert.equal(w.reverts(), 1);
  assert.equal(w.show('v'), 'ok');
  assert.match(r.outcomes[1].tech, /already on the main line/);
});

test('the third and last push of a revert arrives and its answer is lost: the change counts as taken out', async (t) => {
  const w = await broken(t);
  const hook = losePushes(w.repo, 3);
  const r = await w.run();
  assert.equal(hook.tries(), 3);
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(r.revertSha, w.main());
  assert.equal(w.reverts(), 1);
  assert.equal(w.show('v'), 'ok');
});

test('the last push of a revert arrives and somebody else\'s commit lands on top: the revert is the answer', async (t) => {
  const w = await broken(t);
  losePushes(w.repo, 3, { arrived: moveLine(w.remote) });
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(r.revertSha, sh(w.remote, 'rev-parse', 'refs/heads/main^'));
  assert.equal(w.reverts(), 1);
});

test('the same bisect run again, its first result thrown away, ends with the first revert', async (t) => {
  const w = await broken(t);
  const first = await w.run();
  assert.equal(first.revertSha, w.main());

  const second = await w.run();
  assert.deepEqual(codes(second), ['culprit_found', 'reverted']);
  assert.equal(second.revertSha, first.revertSha);
  assert.equal(w.main(), first.revertSha, 'nothing more was pushed');

  const later = pushCommit(w.remote, { e: 'eight\n' }, 'L-8 work');
  const third = await w.run();
  assert.deepEqual(codes(third), ['culprit_found', 'reverted']);
  assert.equal(third.revertSha, first.revertSha);
  assert.equal(w.main(), later);
  assert.equal(w.reverts(), 1);
});

test('another task\'s revert, or a commit by hand, that takes the change out is not taken for this task\'s revert', async (t) => {
  for (const message of [
    'taken back by hand',
    'Revert L-3: it broke the tests on main\n\nTask: L-3',
    `${SUBJECT}\n\nTask: L-20`,
    `${SUBJECT} again\n\nTask: L-2`,
    `${SUBJECT}\n\nSee Task: L-2`,
  ]) {
    const w = await broken(t);
    const fixed = pushCommit(w.remote, { v: 'ok\n' }, message);
    const r = await w.run();
    assert.deepEqual(codes(r), ['culprit_found', 'already_gone'], message);
    assert.equal(r.revertSha, null, message);
    assert.equal(w.main(), fixed, message);
  }
});

test('a revert of the same task from before the red commit is not taken for one of this merge', async (t) => {
  const w = await broken(t, (remote, merged) => {
    const from = remoteMain(remote);
    merged.push({ taskId: null, from, sha: pushCommit(remote, { old: 'x\n' }, `${SUBJECT}\n\nTask: L-2`) });
  });
  pushCommit(w.remote, { v: 'ok\n' }, 'taken back by hand');
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'already_gone']);
  assert.equal(r.revertSha, null);
});

test('pushes of a revert that never arrive are still a failed push, with git\'s reason', async (t) => {
  const w = await broken(t);
  losePushes(w.repo, 0, { refused: moveLine(w.remote) });
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'push_failed']);
  assert.equal(r.revertSha, null);
  assert.match(r.outcomes[1].tech, /the connection was lost/);
  assert.equal(w.reverts(), 0);
  assert.equal(w.show('v'), 'broken');
});

// ---------- a merge ----------

async function attempted(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'built.txt'), 'built\n'); sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'the change');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const payload: MergePayload = {
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  };
  const logged: string[] = [];
  const merge = () => mergeAttempt(home, payload, (line) => { logged.push(line); });
  const onMain = () => sh(remote.remote, 'ls-tree', '--name-only', 'main').split('\n');
  return { remote: remote.remote, dir: wt.dir, head, merge, logged, onMain };
}

test('the third push of a merge arrives and its answer is lost: merged, and the worktree is gone', async (t) => {
  const w = await attempted(t);
  const hook = losePushes(w.dir, 3);
  const r = await w.merge();
  assert.equal(hook.tries(), 3);
  assert.deepEqual(r, { outcome: 'merged', sha: w.head });
  assert.equal(remoteMain(w.remote), w.head);
  assert.equal(existsSync(w.dir), false);
  assert.match(w.logged.join(''), /is on main, although the push reported a failure/);
});

test('the same for a rebased commit with somebody else\'s commit on top before the last look', async (t) => {
  const w = await attempted(t);
  pushCommit(w.remote, { 'other.txt': 'other\n' }, 'someone else');
  losePushes(w.dir, 3, { arrived: moveLine(w.remote) });
  const r = await w.merge();
  const pushed = sh(w.remote, 'rev-parse', 'refs/heads/main^');
  assert.notEqual(pushed, w.head, 'the attempt was rebased');
  assert.deepEqual(r, { outcome: 'merged', sha: pushed });
  assert.ok(w.onMain().includes('built.txt'));
  assert.equal(existsSync(w.dir), false);
});

test('three pushes of a merge that do not arrive, the main line standing still: the error as before', async (t) => {
  const w = await attempted(t);
  const before = remoteMain(w.remote);
  losePushes(w.dir, 0);
  const r = await w.merge();
  assert.equal(r.outcome, 'error');
  assert.match(r.detail!, /^The push to main was refused 3 times, although the main line did not move: /);
  assert.match(r.detail!, /the connection was lost/);
  assert.equal(remoteMain(w.remote), before);
  assert.equal(existsSync(w.dir), true, 'the attempt is kept');
});

test('three pushes of a merge that do not arrive, the main line moving: the error as before', async (t) => {
  const w = await attempted(t);
  losePushes(w.dir, 0, { refused: moveLine(w.remote) });
  const r = await w.merge();
  assert.deepEqual(r, { outcome: 'error', detail: 'The push to main was refused 3 times because the main line kept moving.', cause: 'main_moving' });
  assert.ok(!w.onMain().includes('built.txt'));
  assert.equal(existsSync(w.dir), true);
});
