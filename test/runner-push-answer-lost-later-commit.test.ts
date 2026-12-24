// What a lost push answer leaves for later, once the main line has moved on: a retried or repeated merge names its own
// commit and not the newest one, and a change taken back out is still known as taken out when later work clashes with it
// or the job is stopped. A pre-push hook in the clone plays the lost answer, as in runner-push-answer-lost.test.ts.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

/** A commit on top of the remote's main line that rewrites one file, made from inside a hook. */
const changeOnLine = (remote: string, path: string, text: string) =>
  `( unset $(git rev-parse --local-env-vars); d=$(mktemp -d) && git clone -q "${remote}" "$d" && cd "$d" && printf '${text}\\n' > ${path} && git add -A && git commit -q -m 'later work' && git push -q origin HEAD:main; rm -rf "$d" )`;

/**
 * Every push from the clone fails. Try number `arrivesOn` reaches the remote first; 0 means none does. `after` is what
 * happens once a try is over, before the caller can look.
 */
function losePushes(clone: string, arrivesOn: number, after: { arrived?: string; refused?: string } = {}) {
  const hooks = sh(clone, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks');
  const count = join(hooks, 'tries');
  const file = join(hooks, 'pre-push');
  writeFileSync(file, [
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
  return {
    tries: () => (existsSync(count) ? readFileSync(count, 'utf8').split('\n').filter(Boolean).length : 0),
    heal: () => rmSync(file),
  };
}

// ---------- a merge ----------

/** An attempt of one commit per entry of `commits`, and newer work on the main line, so that the merge rebases it. */
async function attempted(t: TestContext, commits: Record<string, string>[] = [{ 'built.txt': 'built\n' }]) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  for (const [i, files] of commits.entries()) {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(wt.dir, path), text);
    sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', `the change, part ${i + 1}`);
  }
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const payload: MergePayload = {
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  };
  const logged: string[] = [];
  const merge = () => mergeAttempt(home, payload, (line) => { logged.push(line); });
  pushCommit(remote.remote, { 'other.txt': 'other\n' }, 'newer work');
  /** The newest commit of the main line with this subject. */
  const named = (subject: string) => sh(remote.remote, 'log', '-1', '--format=%H', '--fixed-strings', `--grep=${subject}`, 'main');
  return { remote: remote.remote, dir: wt.dir, head, merge, logged, named };
}

for (const [name, on, before] of [['first', 1, {}], ['second', 2, { refused: true }]] as const) {
  test(`the ${name} push of a rebased attempt arrives without an answer, with a commit on top: merged with the attempt's commit`, async (t) => {
    const w = await attempted(t);
    const hook = losePushes(w.dir, on, { arrived: moveLine(w.remote), refused: 'refused' in before ? moveLine(w.remote) : undefined });
    const r = await w.merge();
    const own = w.named('the change, part 1');
    assert.notEqual(own, w.head, 'the attempt was rebased');
    assert.notEqual(own, remoteMain(w.remote), 'somebody else\'s commit is on top');
    assert.deepEqual(r, { outcome: 'merged', sha: own });
    assert.equal(hook.tries(), on, 'nothing more is pushed');
    assert.equal(existsSync(w.dir), false);
    assert.match(w.logged.join(''), new RegExp(`${own.slice(0, 12)} is on main, although the push reported a failure`));
  });
}

test('the commit on top changes the attempt\'s own lines: still merged, not a conflict', async (t) => {
  const w = await attempted(t);
  const hook = losePushes(w.dir, 1, { arrived: changeOnLine(w.remote, 'built.txt', 'changed since') });
  const r = await w.merge();
  assert.deepEqual(r, { outcome: 'merged', sha: w.named('the change, part 1') });
  assert.equal(hook.tries(), 1);
});

for (const [name, commits] of [
  ['one commit', [{ 'built.txt': 'built\n' }]],
  ['two commits', [{ 'built.txt': 'built\n' }, { 'more.txt': 'more\n' }]],
] as const) {
  test(`a new merge job after a push whose answer was lost names the rebased commit: an attempt of ${name}`, async (t) => {
    const w = await attempted(t, [...commits]);
    // The remote is out of reach right after the push, so the first job cannot look and leaves everything in place.
    const hook = losePushes(w.dir, 1, { arrived: 'mv "$2" "$2.away"' });
    assert.equal((await w.merge()).outcome, 'error');
    renameSync(`${w.remote}.away`, w.remote);
    hook.heal();
    assert.equal(existsSync(w.dir), true, 'the worktree is still there');
    const own = remoteMain(w.remote);
    pushCommit(w.remote, { 'later.txt': 'later\n' }, 'somebody else, later');

    const r = await w.merge();
    assert.deepEqual(r, { outcome: 'merged', sha: own });
    assert.equal(own, w.named(`the change, part ${commits.length}`), 'the last of the attempt\'s commits');
    assert.equal(existsSync(w.dir), false);
  });
}

test('an attempt whose content somebody else put on the main line in one different commit is answered with the tip', async (t) => {
  for (const [commits, theirs] of [
    [[{ 'built.txt': 'built\n' }], { 'built.txt': 'built\n', 'extra.txt': 'extra\n' }],
    [[{ 'built.txt': 'built\n' }, { 'more.txt': 'more\n' }], { 'built.txt': 'built\n', 'more.txt': 'more\n' }],
  ] as const) {
    const w = await attempted(t, [...commits]);
    pushCommit(w.remote, theirs, 'the same content, done by somebody else');
    const tip = pushCommit(w.remote, { 'later.txt': 'later\n' }, 'somebody else, later');
    const r = await w.merge();
    assert.deepEqual(r, { outcome: 'merged', sha: tip });
    assert.equal(remoteMain(w.remote), tip, 'nothing was pushed');
  }
});

// ---------- a change taken back out ----------

const PASSED: ChecksResult = { outcome: 'passed' };
const FAILED: ChecksResult = { outcome: 'failed', failed: { cmd: 'grep -qx ok v', exit: 1, output_tail: 'v is not ok' } };
const SUBJECT = 'Revert L-2: it broke the tests on main';

/** Three merges, the second of which breaks the suite (the file `v` must read "ok"). */
async function broken(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-later-test-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'base');
  const repo = await ensureClone(new RunnerHome(root), { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' });
  const merged: MergedTask[] = [];
  const merge = (taskId: string, files: Record<string, string>) => {
    const from = remoteMain(remote.remote);
    merged.push({ taskId, from, sha: pushCommit(remote.remote, files, `${taskId} work`) });
  };
  merge('L-1', { a: 'one\n' });
  merge('L-2', { v: 'broken\n' });
  merge('L-3', { b: 'three\n' });
  const red = remoteMain(remote.remote);
  /** A stop that is in force from the moment the file `stop` exists, which a hook can make between two push tries. */
  const stop = join(work, 'stop');
  const signal = { get aborted() { return existsSync(stop); } } as AbortSignal;
  const run = () => bisectAndRevert({
    repo, mainBranch: 'main', green, red, merged: [...merged], workDir: work, signal,
    suite: async (dir) => (readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? PASSED : FAILED),
  });
  /** Reverts a commit of the main line with git's own revert, in git's own words. */
  const gitRevert = (commit: string) => {
    const clone = tempDir('vibmngr-revert-');
    try {
      sh(clone, 'clone', '-q', remote.remote, '.');
      sh(clone, 'revert', '--no-edit', commit);
      sh(clone, 'push', '-q', 'origin', 'HEAD:main');
    } finally { rmSync(clone, { recursive: true, force: true }); }
  };
  return { remote: remote.remote, repo, red, run, stop: `: > "${stop}"`, gitRevert };
}

const codes = (r: BisectResult) => r.outcomes.map((o) => o.code);

test('a revert that arrived without an answer, then a commit on the same lines: reverted, and nothing more is pushed', async (t) => {
  const w = await broken(t);
  const hook = losePushes(w.repo, 1, { arrived: changeOnLine(w.remote, 'v', 'changed since') });
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(r.revertSha, sh(w.remote, 'rev-parse', 'refs/heads/main^'));
  assert.equal(sh(w.remote, 'log', '-1', '--format=%s', r.revertSha!), SUBJECT);
  assert.equal(hook.tries(), 1);

  // The same in a later job.
  const tip = remoteMain(w.remote);
  const again = await w.run();
  assert.deepEqual(codes(again), ['culprit_found', 'reverted']);
  assert.equal(again.revertSha, r.revertSha);
  assert.equal(remoteMain(w.remote), tip);
  assert.equal(hook.tries(), 1);
});

test('the same clash with no revert of this task on the main line stays a conflict', async (t) => {
  const w = await broken(t);
  const tip = pushCommit(w.remote, { v: 'changed since\n' }, 'Revert L-3: it broke the tests on main\n\nTask: L-3');
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'revert_conflict']);
  assert.equal(r.revertSha, null);
  assert.equal(remoteMain(w.remote), tip);
});

test('a revert that was itself reverted does not count', async (t) => {
  const w = await broken(t);
  const first = await w.run();
  w.gitRevert(first.revertSha!);

  // Taken out again by hand: it is gone, but not because of a revert that still stands.
  const clash = pushCommit(w.remote, { v: 'changed since\n' }, 'later work');
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'revert_conflict']);
  assert.equal(r.revertSha, null);
  assert.equal(remoteMain(w.remote), clash);

  const byHand = pushCommit(w.remote, { v: 'ok\n' }, 'taken back by hand');
  const gone = await w.run();
  assert.deepEqual(codes(gone), ['culprit_found', 'already_gone']);
  assert.equal(gone.revertSha, null);
  assert.equal(remoteMain(w.remote), byHand);
});

test('a stop after a revert\'s push that arrived ends as reverted', async (t) => {
  const w = await broken(t);
  const hook = losePushes(w.repo, 1, { arrived: `${w.stop}; ${moveLine(w.remote)}` });
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(r.revertSha, sh(w.remote, 'rev-parse', 'refs/heads/main^'));
  assert.equal(hook.tries(), 1, 'nothing is pushed after a stop');
});

test('a stop after a revert\'s push that did not arrive ends as the stop', async (t) => {
  const w = await broken(t);
  const hook = losePushes(w.repo, 0, { refused: w.stop });
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'could_not_run']);
  assert.match(r.outcomes[1].tech, /stopped.*still in main/);
  assert.equal(r.revertSha, null);
  assert.equal(remoteMain(w.remote), w.red);
  assert.equal(hook.tries(), 1);
});

test('a stop when the main line cannot be looked at ends as not known', async (t) => {
  const w = await broken(t);
  losePushes(w.repo, 1, { arrived: `${w.stop}; mv "$2" "$2.away"` });
  const r = await w.run();
  renameSync(`${w.remote}.away`, w.remote);
  assert.deepEqual(codes(r), ['culprit_found', 'revert_unknown']);
  assert.equal(r.revertSha, null);
});
