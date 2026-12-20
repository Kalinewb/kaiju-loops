// Bisect and revert. The first block is the cases of the loop scripts' `tests/bisect-test.sh`, ported; the rest are the
// cases the product adds. (Not ported: that file's flake ledger, which belongs to the flake rerun, and its check that
// reverts do not fail a task in flight, which the merge job's rebase covers.)
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { BisectInput, BisectResult, MergedTask } from '../runner/bisect.ts';
import { RunnerHome, ensureClone } from '../runner/git.ts';
import type { ChecksResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const PASSED: ChecksResult = { outcome: 'passed' };
const FAILED: ChecksResult = { outcome: 'failed', failed: { cmd: 'grep -qx ok v', exit: 1, output_tail: 'v is not ok' } };
const CANNOT: ChecksResult = { outcome: 'could_not_run', detail: 'the test machine is out of space' };

/** The suite of these tests: the file `v` must read "ok". */
const fileSuite = async (dir: string) => (readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? PASSED : FAILED);

async function world(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-bisect-test-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'base');
  const repo = await ensureClone(new RunnerHome(root), { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' });
  const merged: MergedTask[] = [];
  /** A move of the main line, recorded the way the product records its merges. No task id: a release or a revert. */
  const merge = (taskId: string | null, ...commits: Record<string, string>[]) => {
    const from = remoteMain(remote.remote);
    let sha = from;
    for (const files of commits) sha = pushCommit(remote.remote, files, `${taskId ?? 'release'} work`);
    merged.push({ taskId, from, sha });
    return sha;
  };
  const run = (o: Partial<BisectInput> = {}) => bisectAndRevert({
    repo, mainBranch: 'main', green, red: merged.at(-1)?.sha ?? green, merged: [...merged], suite: fileSuite, workDir: work, ...o,
  });
  const show = (path: string) => sh(remote.remote, 'show', `refs/heads/main:${path}`);
  return { remote, repo, work, green, merged, merge, run, show, main: () => remoteMain(remote.remote) };
}

const codes = (r: BisectResult) => r.outcomes.map((o) => o.code);
/** Three merges, the second of which breaks the suite. */
async function broken(t: TestContext) {
  const w = await world(t);
  w.merge('L-1', { a: 'one\n' });
  w.merge('L-2', { v: 'broken\n' });
  w.merge('L-3', { b: 'three\n' });
  return w;
}

// ---------- ported from bisect-test.sh ----------

test('the culprit merge is found and reverted in one commit on the main line, and the other merges stay', async (t) => {
  const w = await broken(t); const red = w.main();
  const r = await w.run();
  assert.equal(r.culprit, 'L-2');
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(w.show('v'), 'ok');
  assert.equal(w.show('a'), 'one'); assert.equal(w.show('b'), 'three');
  assert.equal(r.revertSha, w.main(), 'the revert is pushed');
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), red, 'one commit on top: nothing was rewritten');
  assert.equal(sh(w.remote.remote, 'log', '-1', '--format=%s', 'main'), 'Revert L-2: it broke the tests on main');
  assert.match(sh(w.remote.remote, 'log', '-1', '--format=%b', 'main'), /grep -qx ok v/);
  assert.equal(r.failed?.output_tail, 'v is not ok', 'the task can be given the failure');
});

test('the last green commit fails too: the cause is outside the code and nothing is reverted', async (t) => {
  const w = await broken(t); const before = w.main();
  const r = await w.run({ suite: async () => FAILED });
  assert.deepEqual(codes(r), ['outside_code']);
  assert.equal(r.culprit, null); assert.equal(r.revertSha, null);
  assert.equal(w.main(), before);
});

test('the main line was moved by hand since the last green commit: no bisect', async (t) => {
  const w = await world(t);
  w.merge('L-1', { a: 'one\n' });
  pushCommit(w.remote.remote, { c: 'x\n' }, 'by hand');
  w.merge('L-4', { v: 'bad\n' });
  const before = w.main(); let runs = 0;
  const r = await w.run({ suite: async () => { runs++; return FAILED; } });
  assert.deepEqual(codes(r), ['moved_by_hand']);
  assert.equal(runs, 0);
  assert.equal(w.main(), before);
});

test('a hand move after the last merge is not a run of merges either', async (t) => {
  const w = await broken(t);
  const red = pushCommit(w.remote.remote, { c: 'x\n' }, 'by hand');
  assert.deepEqual(codes(await w.run({ red })), ['moved_by_hand']);
  assert.equal(w.main(), red);
});

test('only the culprit\'s own commits are reverted: a release just before it stays', async (t) => {
  const w = await world(t);
  w.merge(null, { 'manifest.json': '1.0.1\n' });
  w.merge('L-6', { v: 'nope\n' });
  const r = await w.run();
  assert.equal(r.culprit, 'L-6');
  assert.equal(w.show('v'), 'ok');
  assert.equal(w.show('manifest.json'), '1.0.1');
});

test('a suite that cannot run blames nothing and reverts nothing', async (t) => {
  const w = await broken(t); const before = w.main();
  const unjudged = async () => ({ outcome: 'blocked' }) as unknown as ChecksResult; // an answer that is neither passed nor failed
  for (const suite of [async () => CANNOT, unjudged, async (): Promise<ChecksResult> => { throw new Error('boom'); }]) {
    const r = await w.run({ suite });
    assert.deepEqual(codes(r), ['could_not_run']);
    assert.equal(r.culprit, null); assert.equal(r.revertSha, null); assert.deepEqual(r.suspects, []);
  }
  assert.equal(w.main(), before);
});

test('the main line moved after the red commit: the culprit is still reverted, on the main line as it is now', async (t) => {
  const w = await broken(t); const red = w.main();
  const later = pushCommit(w.remote.remote, { e: 'eight\n' }, 'L-8 work');
  const r = await w.run({ red });
  assert.equal(r.culprit, 'L-2');
  assert.equal(w.show('v'), 'ok'); assert.equal(w.show('e'), 'eight');
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), later);
});

// ---------- what the product adds ----------

test('a failure that passes on a rerun is flaky and blames nothing', async (t) => {
  const w = await broken(t); const before = w.main();
  // Passes straight away on the red commit; fails once and then passes on the red commit.
  for (const results of [[PASSED], [FAILED, PASSED]]) {
    const queue = [...results];
    const r = await w.run({ suite: async () => queue.shift()! });
    assert.deepEqual(codes(r), ['flaky']);
    assert.equal(r.culprit, null);
    assert.equal(queue.length, 0);
  }
  assert.equal(w.main(), before);
});

test('a flaky failure on a commit in between blames nothing', async (t) => {
  const w = await broken(t); const before = w.main(); const seen = new Set<string>();
  const r = await w.run({ suite: async (dir) => {
    const sha = sh(dir, 'rev-parse', 'HEAD');
    if (sha === w.green) return PASSED;
    if (sha === w.merged[2].sha) return FAILED;
    if (seen.has(sha)) return PASSED;
    seen.add(sha); return FAILED;
  } });
  assert.deepEqual(codes(r), ['flaky']);
  assert.equal(r.culprit, null);
  assert.equal(w.main(), before);
});

test('a commit in between that cannot be tested: the tasks still in question are reported, none is blamed', async (t) => {
  const w = await broken(t); const before = w.main();
  const r = await w.run({ suite: async (dir) => {
    const sha = sh(dir, 'rev-parse', 'HEAD');
    return sha === w.green ? PASSED : sha === w.merged[2].sha ? FAILED : CANNOT;
  } });
  assert.deepEqual(codes(r), ['could_not_run']);
  assert.equal(r.culprit, null);
  assert.deepEqual(r.suspects, ['L-1', 'L-2', 'L-3']);
  assert.equal(w.main(), before);
});

test('two tasks that reached the main line in one move are reported as suspects, not guessed', async (t) => {
  const w = await world(t);
  const sha = w.merge('L-1', { a: 'one\n' }, { v: 'bad\n' });
  w.merged.push({ taskId: 'L-2', from: w.merged[0].from, sha });
  const r = await w.run();
  assert.deepEqual(codes(r), ['several_suspects']);
  assert.equal(r.culprit, null);
  assert.deepEqual(r.suspects, ['L-1', 'L-2']);
  assert.equal(w.main(), sha);
});

test('a release that breaks the tests is not pinned on the task after it', async (t) => {
  const w = await world(t);
  w.merge(null, { v: 'bad\n' });
  const red = w.merge('L-1', { a: 'one\n' });
  const r = await w.run();
  assert.deepEqual(codes(r), ['not_a_task']);
  assert.equal(r.culprit, null);
  assert.equal(w.main(), red);
});

test('a task of several commits is reverted whole, in one commit', async (t) => {
  const w = await world(t);
  w.merge('L-1', { a: 'one\n' });
  const red = w.merge('L-2', { c: 'first\n' }, { v: 'bad\n' }, { d: 'third\n' });
  const r = await w.run();
  assert.equal(r.culprit, 'L-2');
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), red);
  assert.equal(sh(w.remote.remote, 'ls-tree', '--name-only', 'main'), 'README.md\na\nv');
});

test('a revert that conflicts with later work is reported and the main line is left alone', async (t) => {
  const w = await world(t);
  w.merge('L-1', { v: 'bad\n' });
  w.merge('L-2', { v: 'worse\n' });
  const before = w.main();
  // Green, then L-1 fails: L-1 is the culprit, and L-2 has since rewritten the same line.
  const r = await w.run();
  assert.equal(r.culprit, 'L-1');
  assert.equal(r.revertSha, null);
  assert.deepEqual(codes(r), ['culprit_found', 'revert_conflict']);
  assert.match(r.outcomes[1].tech, /\bv\b/);
  assert.equal(w.main(), before);
});

test('a change that was already taken back out is not reverted twice', async (t) => {
  const w = await broken(t); const red = w.main();
  const fixed = pushCommit(w.remote.remote, { v: 'ok\n' }, 'taken back by hand');
  const r = await w.run({ red });
  assert.deepEqual(codes(r), ['culprit_found', 'already_gone']);
  assert.equal(r.revertSha, null);
  assert.equal(w.main(), fixed);
});

test('a main line that was rewritten since the red commit is left alone', async (t) => {
  const w = await broken(t); const red = w.main();
  sh(w.repo, 'fetch', '-q', 'origin'); // the clone has the red commit: it is where the tests ran
  sh(w.remote.remote, 'update-ref', 'refs/heads/main', w.green);
  const r = await w.run({ red });
  assert.deepEqual(codes(r), ['culprit_found', 'main_rewritten']);
  assert.equal(w.main(), w.green);
});

test('no green commit on record: nothing to bisect', async (t) => {
  const w = await broken(t);
  const r = await w.run({ green: null });
  assert.deepEqual(codes(r), ['no_green']);
  assert.equal(r.culprit, null);
});

/** A rule in the remote that refuses pushes, the first `times` of them. */
function refusePushes(remote: string, times: number) {
  const hook = join(remote, 'hooks', 'pre-receive');
  writeFileSync(hook, `#!/bin/sh\nn=$(cat "${remote}/refused" 2>/dev/null || echo 0)\n[ "$n" -ge ${times} ] && exit 0\necho $((n + 1)) > "${remote}/refused"\necho "not now" >&2\nexit 1\n`);
  chmodSync(hook, 0o755);
}

test('a push that is refused once is tried again', async (t) => {
  const w = await broken(t);
  refusePushes(w.remote.remote, 1);
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(w.show('v'), 'ok');
});

test('a push that keeps being refused is reported and never forced', async (t) => {
  const w = await broken(t); const before = w.main();
  refusePushes(w.remote.remote, 100);
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'push_failed']);
  assert.equal(r.revertSha, null);
  assert.match(r.outcomes[1].tech, /not now/);
  assert.equal(w.main(), before);
});

test('a commit that does not exist is reported as an error, not thrown', async (t) => {
  const w = await broken(t);
  const r = await w.run({ red: 'f'.repeat(40) });
  assert.deepEqual(codes(r), ['error']);
  assert.equal(r.culprit, null);
});

test('every outcome has a code and both wordings, with no ids, hashes or commands in the plain one', async (t) => {
  const w = await broken(t);
  const results = [
    await w.run({ green: null }),
    await w.run({ suite: async () => CANNOT }),
    await w.run({ suite: async () => PASSED }),
    await w.run({ suite: async () => FAILED }),
    await w.run(),
  ];
  for (const o of results.flatMap((r) => r.outcomes)) {
    assert.ok(o.code && o.tech && o.plain, o.code);
    assert.doesNotMatch(o.plain, /L-\d|[0-9a-f]{7}|grep|\bgit\b|\/|bisect|revert|commit|runner|oracle|gate|lane/i, o.code);
  }
  assert.match(results.at(-1)!.outcomes[0].tech, /L-2/);
});

test('the temporary copy the tests ran in is removed, and the clone forgets it', async (t) => {
  const w = await broken(t); const dirs: string[] = [];
  await w.run({ suite: async (dir) => { dirs.push(dir); return fileSuite(dir); } });
  assert.ok(dirs.length > 0);
  assert.equal(existsSync(dirs[0]), false);
  assert.deepEqual(readdirSync(w.work), []);
  assert.equal(sh(w.repo, 'worktree', 'list').split('\n').length, 1);
});
