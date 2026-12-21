import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RunnerHome, createWorktree, ensureClone } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload } from '../shared/runner-api.ts';
import { makeRemote, remoteMain, sh, tempDir } from './helpers/git.ts';

function world() {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const payload = (head: string): MergePayload => ({
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  });
  const attempt = async (file: string, text: string) => {
    const wt = await createWorktree(home, project, 'N-1', 1);
    writeFileSync(join(wt.dir, file), text); sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', `edit ${file}`);
    return { wt, head: sh(wt.dir, 'rev-parse', 'HEAD') };
  };
  return { remote, home, project, root, payload, attempt, close() { remote.close(); rmSync(root, { recursive: true, force: true }); } };
}

async function until(what: string, ok: () => boolean, ms = 10000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`${what}: still not true after ${ms} ms`);
    await sleep(20);
  }
}

const SETTLED = Symbol('settled');
const settledIn = <T>(p: Promise<T>, ms: number) => Promise.race([p.then(() => SETTLED, () => SETTLED), sleep(ms).then(() => 'pending' as const)]);

test('a merge\'s push holds the repository\'s turn: another job\'s fetch on the clone waits until the push is over', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt('built.txt', 'built\n');
  const started = join(w.root, 'started'), release = join(w.root, 'release');
  // The remote holds every push open until the test releases it (or about 10 s pass, so a broken test cannot hang the suite).
  writeFileSync(join(w.remote.remote, 'hooks', 'pre-receive'),
    `#!/bin/sh\n: > '${started}'\ni=0\nwhile [ ! -e '${release}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\nexit 0\n`, { mode: 0o755 });

  const merge = mergeAttempt(w.home, w.payload(head));
  try {
    await until('the push never reached the remote (no "started" marker)', () => existsSync(started));
    const fetch = ensureClone(w.home, w.project);
    assert.equal(await settledIn(fetch, 300), 'pending', 'the clone\'s fetch finished while the merge\'s push was still in flight: the push did not take the repository\'s turn');
    writeFileSync(release, '');
    await fetch;
  } finally {
    writeFileSync(release, '');
  }
  const r = await merge;
  assert.deepEqual(r, { outcome: 'merged', sha: head });
  assert.equal(remoteMain(w.remote.remote), head);
});
