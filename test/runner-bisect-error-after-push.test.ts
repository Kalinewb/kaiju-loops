// What a search for the breaking change says when a step after its push fails: what is on the main line, not only that
// something failed. A pre-push hook in the clone plays the push (its answer lost, or accepted), and a post-checkout hook
// makes the next checkout fail: git ends a checkout with the hook's exit status.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { BisectResult, MergedTask } from '../runner/bisect.ts';
import { RunnerHome, ensureClone } from '../runner/git.ts';
import type { ChecksResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const PASSED: ChecksResult = { outcome: 'passed' };
const FAILED: ChecksResult = { outcome: 'failed', failed: { cmd: 'grep -qx ok v', exit: 1, output_tail: 'v is not ok' } };
const SUBJECT = 'Revert L-2: it broke the tests on main';
/** What the failing checkout prints, so that the first error can be told from any later one. */
const BROKEN = 'the copy could not be switched';

/** Three merges, the second of which breaks the suite (the file `v` must read "ok"). */
async function broken(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-after-push-test-');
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
  const logged: string[] = [];
  const run = () => bisectAndRevert({
    repo, mainBranch: 'main', green, red, merged: [...merged], workDir: work, log: (text) => { logged.push(text); },
    suite: async (dir) => (readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? PASSED : FAILED),
  });
  const main = () => remoteMain(remote.remote);
  /** How many commits after the red one carry the subject of the product's revert. */
  const reverts = () => sh(remote.remote, 'log', '--format=%s', `${red}..main`).split('\n').filter((s) => s === SUBJECT).length;
  const hooks = sh(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks');
  const count = join(hooks, 'tries');
  const tries = () => (existsSync(count) ? readFileSync(count, 'utf8').split('\n').filter(Boolean).length : 0);
  const hook = (name: string, lines: string[]) => writeFileSync(join(hooks, name), ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
  return { remote: remote.remote, repo, red, run, main, reverts, logged, count, tries, hook };
}

type World = Awaited<ReturnType<typeof broken>>;

/**
 * Every push from the clone fails; with `arrives` the first one reaches the remote all the same. Pushing to the address,
 * not to `origin`, leaves the clone's record of the main line as it was, as a lost answer does.
 */
const losePushes = (w: World, arrives: boolean) => w.hook('pre-push', [
  'read local_ref local_sha remote_ref remote_sha',
  `echo x >> "${w.count}"`,
  ...(arrives ? [`[ "$(wc -l < "${w.count}")" -ne 1 ] || git push -q --no-verify "$2" "$local_sha:$remote_ref" || exit 2`] : []),
  'echo "the connection was lost" >&2',
  'exit 1',
]);

/** Once a push was tried every checkout ends with an error; `first` happens before that. */
const breakCheckouts = (w: World, first = ':') => w.hook('post-checkout', [
  `[ -f "${w.count}" ] || exit 0`,
  first,
  `echo "${BROKEN}" >&2`,
  'exit 1',
]);

const codes = (r: BisectResult) => r.outcomes.map((o) => o.code);

test('a push arrives, its answer is lost and the next checkout fails: the change counts as taken out', async (t) => {
  const w = await broken(t);
  losePushes(w, true);
  breakCheckouts(w);
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(r.revertSha, w.main());
  assert.equal(w.reverts(), 1);
  assert.equal(w.tries(), 1, 'nothing is pushed a second time');
  assert.match(w.logged.join(''), new RegExp(BROKEN), 'the error is still written down');
});

test('a push is accepted and only the clone\'s own record cannot be written: reverted', async (t) => {
  const w = await broken(t);
  const lock = sh(w.repo, 'rev-parse', '--path-format=absolute', '--git-path', 'refs/remotes/origin/main.lock');
  w.hook('pre-push', [`echo x >> "${w.count}"`, `mkdir -p "$(dirname "${lock}")" && : > "${lock}"`, 'exit 0']);
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(r.revertSha, w.main());
  assert.equal(w.reverts(), 1);
  assert.equal(w.tries(), 1);
  assert.notEqual(sh(w.repo, 'rev-parse', 'refs/remotes/origin/main'), w.main(), 'the record was not written');
  assert.match(w.logged.join(''), /could not record .*update-ref failed/s);
});

test('a push was tried, the next step fails and the main line cannot be fetched: not known', async (t) => {
  const w = await broken(t);
  losePushes(w, true);
  breakCheckouts(w, `[ ! -d "${w.remote}" ] || mv "${w.remote}" "${w.remote}.away"`);
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'revert_unknown']);
  assert.equal(r.revertSha, null);
  assert.match(r.outcomes[1].tech, new RegExp(`git checkout failed: .*${BROKEN}.*git fetch failed`, 's'));
  assert.equal(w.tries(), 1);
});

test('no push arrived, the next step fails and the main line can be read: an error, as before', async (t) => {
  const w = await broken(t);
  losePushes(w, false);
  breakCheckouts(w);
  const before = w.main();
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'error']);
  assert.equal(r.revertSha, null);
  assert.match(r.outcomes[1].tech, new RegExp(`^bisect failed: git checkout failed: .*${BROKEN}`, 's'));
  assert.equal(w.main(), before);
  assert.equal(w.reverts(), 0);
  assert.equal(w.tries(), 1);
});

test('a failure before any push is an error, as before, and nothing is pushed', async (t) => {
  const w = await broken(t);
  // Only the tip is refused, so the search itself runs and the failure comes as the change is about to be taken out.
  const tip = pushCommit(w.remote, { c: 'later\n' }, 'L-4 work');
  w.hook('post-checkout', [`[ "$2" = "${tip}" ] || exit 0`, `echo "${BROKEN}" >&2`, 'exit 1']);
  w.hook('pre-push', [`echo x >> "${w.count}"`, 'exit 0']);
  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'error']);
  assert.equal(r.revertSha, null);
  assert.match(r.outcomes[1].tech, new RegExp(`^bisect failed: git checkout failed: .*${BROKEN}`, 's'));
  assert.equal(w.tries(), 0);
  assert.equal(w.main(), tip);
});
