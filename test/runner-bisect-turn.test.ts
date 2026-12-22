// A bisect's revert push holds the repository's turn: the bisect twin of runner-merge-turn.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { MergedTask } from '../runner/bisect.ts';
import { RunnerHome, ensureClone } from '../runner/git.ts';
import type { ChecksResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, tempDir } from './helpers/git.ts';

const PASSED: ChecksResult = { outcome: 'passed' };
const FAILED: ChecksResult = { outcome: 'failed', failed: { cmd: 'grep -qx ok v', exit: 1, output_tail: 'v is not ok' } };

async function until(what: string, ok: () => boolean, ms = 10000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`${what}: still not true after ${ms} ms`);
    await sleep(20);
  }
}

const SETTLED = Symbol('settled');
const settledIn = <T>(p: Promise<T>, ms: number) => Promise.race([p.then(() => SETTLED, () => SETTLED), sleep(ms).then(() => 'pending' as const)]);

async function world(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-bisect-turn-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'base');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const repo = await ensureClone(home, project);
  const merged: MergedTask[] = [];
  const merge = (taskId: string, files: Record<string, string>) => {
    const from = remoteMain(remote.remote);
    const sha = pushCommit(remote.remote, files, `${taskId} work`);
    merged.push({ taskId, from, sha });
    return sha;
  };
  merge('L-1', { a: 'one\n' }); merge('L-2', { v: 'broken\n' }); merge('L-3', { b: 'three\n' });
  const suite = async (dir: string) => readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? PASSED : FAILED;
  return { remote, root, home, project, repo, work, green, merged, suite, red: merged.at(-1)!.sha };
}

test('a bisect\'s revert push holds the repository\'s turn: another job\'s fetch on the clone waits until the push is over', async (t) => {
  const w = await world(t);
  const started = join(w.root, 'started'), release = join(w.root, 'release');
  // Installed only now, after the history is pushed, so it holds the revert's push and nothing else.
  writeFileSync(join(w.remote.remote, 'hooks', 'pre-receive'),
    `#!/bin/sh\n: > '${started}'\ni=0\nwhile [ ! -e '${release}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\nexit 0\n`, { mode: 0o755 });

  const bisect = bisectAndRevert({ repo: w.repo, mainBranch: 'main', green: w.green, red: w.red, merged: w.merged, suite: w.suite, workDir: w.work });
  let fetch: Promise<unknown> | undefined;
  try {
    await until('the revert\'s push never reached the remote (no "started" marker)', () => existsSync(started));
    fetch = ensureClone(w.home, w.project);
    assert.equal(await settledIn(fetch, 300), 'pending', 'the clone\'s fetch finished while the revert\'s push was still in flight: the push did not take the repository\'s turn');
    writeFileSync(release, '');
    await fetch;
  } finally {
    writeFileSync(release, '');
  }
  const r = await bisect;
  assert.equal(r.culprit, 'L-2');
  assert.notEqual(r.revertSha, null);
  assert.equal(r.outcomes.at(-1)?.code, 'reverted');
  assert.equal(remoteMain(w.remote.remote), r.revertSha);
});
