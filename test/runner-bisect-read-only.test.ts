// A suite may leave a folder of the temporary copy read-only, and git cannot then replace a file in it. The bisect opens
// the folders and checks out once more, so that the change that broke the main line is still found and taken out.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { BisectInput, BisectResult, MergedTask } from '../runner/bisect.ts';
import { RunnerHome, ensureClone, openFolders } from '../runner/git.ts';
import type { ChecksResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const noReadOnly = process.platform === 'win32' ? 'folders cannot be made read-only there'
  : process.getuid?.() === 0 && 'root can remove from a read-only folder, so nothing would be tested';

const PASSED: ChecksResult = { outcome: 'passed' };
const FAILED: ChecksResult = { outcome: 'failed', failed: { cmd: 'grep -qx ok s/v', exit: 1, output_tail: 'v is not ok' } };

/** Three merges, the second of which breaks the file the suite judges, `s/v`. */
async function broken(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-bisect-test-');
  const outside = tempDir('vibmngr-outside-');
  t.after(() => {
    remote.close();
    for (const dir of [root, work, outside]) { openFolders(dir); rmSync(dir, { recursive: true, force: true }); }
  });
  const green = pushCommit(remote.remote, { 's/v': 'ok\n' }, 'base');
  const repo = await ensureClone(new RunnerHome(root), { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' });
  const merged: MergedTask[] = [];
  const merge = (taskId: string, files: Record<string, string>) => {
    const from = remoteMain(remote.remote);
    merged.push({ taskId, from, sha: pushCommit(remote.remote, files, `${taskId} work`) });
  };
  merge('L-1', { a: 'one\n' });
  merge('L-2', { 's/v': 'broken\n' });
  merge('L-3', { b: 'three\n' });
  const run = (suite: BisectInput['suite'], o: Partial<BisectInput> = {}) => bisectAndRevert({
    repo, mainBranch: 'main', green, red: merged.at(-1)!.sha, merged, suite, workDir: work, ...o,
  });
  const show = (path: string) => sh(remote.remote, 'show', `refs/heads/main:${path}`);
  return { remote, repo, work, outside, run, show, main: () => remoteMain(remote.remote) };
}

/** Judges `s/v`, does `leave` in the copy, and leaves the folder `s` with these rights. */
const lockingSuite = (mode: number, dirs: string[] = [], leave: (dir: string) => void = () => {}) => async (dir: string) => {
  dirs.push(dir);
  const result = readFileSync(join(dir, 's', 'v'), 'utf8') === 'ok\n' ? PASSED : FAILED;
  leave(dir);
  chmodSync(join(dir, 's'), mode);
  return result;
};

const codes = (r: BisectResult) => r.outcomes.map((o) => o.code);

function assertTakenOut(w: Awaited<ReturnType<typeof broken>>, r: BisectResult, dirs: string[]) {
  assert.deepEqual(codes(r), ['culprit_found', 'reverted'], r.outcomes.at(-1)?.tech);
  assert.equal(r.culprit, 'L-2');
  assert.equal(r.revertSha, w.main());
  assert.equal(w.show('s/v'), 'ok');
  assert.equal(w.show('a'), 'one'); assert.equal(w.show('b'), 'three');
  assert.ok(dirs.length > 0);
  assert.equal(existsSync(dirs[0]!), false, 'the temporary copy is gone');
  assert.deepEqual(readdirSync(w.work), []);
  assert.equal(sh(w.repo, 'worktree', 'list').split('\n').length, 1);
}

for (const [name, mode] of [['read-only', 0o555], ['without any rights', 0o000]] as const) {
  test(`a folder the suite left ${name} does not stop the search: the change is found and taken out`, { skip: noReadOnly }, async (t) => {
    const w = await broken(t); const dirs: string[] = [];
    assertTakenOut(w, await w.run(lockingSuite(mode, dirs)), dirs);
  });
}

test('a link in the copy to a read-only folder outside is not followed', { skip: noReadOnly }, async (t) => {
  const w = await broken(t); const dirs: string[] = [];
  writeFileSync(join(w.outside, 'kept'), 'mine\n');
  chmodSync(w.outside, 0o555);
  const suite = lockingSuite(0o555, dirs, (dir) => {
    openFolders(dir);
    for (const link of [join(dir, 'out'), join(dir, 's', 'out')]) {
      rmSync(link, { force: true });
      symlinkSync(w.outside, link);
    }
  });
  assertTakenOut(w, await w.run(suite), dirs);
  assert.equal(statSync(w.outside).mode & 0o777, 0o555);
  assert.equal(readFileSync(join(w.outside, 'kept'), 'utf8'), 'mine\n');
});

test('a checkout that fails for another reason still ends with an error, not a throw', { skip: noReadOnly }, async (t) => {
  const w = await broken(t); const before = w.main(); const dirs: string[] = [];
  const missing = await w.run(lockingSuite(0o555, dirs), { red: 'f'.repeat(40) });
  assert.deepEqual(codes(missing), ['error']);

  // The lock of a git command in the copy stops the second try as it stopped the first.
  const locked = await w.run(lockingSuite(0o555, dirs, (dir) => writeFileSync(join(sh(dir, 'rev-parse', '--absolute-git-dir'), 'index.lock'), '')));
  assert.deepEqual(codes(locked), ['error']);
  assert.match(locked.outcomes[0]!.tech, /index\.lock/);
  assert.equal(locked.culprit, null); assert.equal(w.main(), before);
  assert.equal(existsSync(dirs[0]!), false);
  assert.deepEqual(readdirSync(w.work), []);
});
