// What the runner does with work the server has taken back: a job named in the hello answer's `discard` list is stopped,
// and the folder of an attempt that a job is still working on is never reported as idle, so the server cannot answer that
// it is to be removed. The server is a stand-in behind the injected fetch; the git work is real.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { createWorktree } from '../runner/git.ts';
import { Runner } from '../runner/index.ts';
import type { BuildPayload, ClaimedJob, KeptAttempt } from '../shared/runner-api.ts';
import { makeRemote, tempDir } from './helpers/git.ts';

/** A provider that stays busy until its job is stopped. It keeps each run's folder and stop signal. */
function busy() {
  const runs: { dir: string; signal: AbortSignal }[] = [];
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(run) {
      runs.push({ dir: run.cwd, signal: run.signal });
      await new Promise<void>((done) => {
        if (run.signal.aborted) done(); else run.signal.addEventListener('abort', () => done(), { once: true });
      });
      return { state: 'aborted', text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0 };
    },
  };
  return { adapter, runs };
}

/** Waits for `ready`, and fails with `what` when it does not come in time. */
async function until(ready: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A runner with room for two builds, its project's repository, and the stand-in server. */
function world(t: TestContext) {
  const remote = makeRemote();
  const root = tempDir('vibmngr-discard-');
  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const job = (taskId: string): ClaimedJob<BuildPayload> => ({
    id: `job-${taskId}`, lease_until: Date.now() + 60_000,
    payload: {
      kind: 'build', project, attempt: { id: `a-${taskId}`, n: 1, branch: `loop/${taskId}-a1` },
      task: { id: taskId, title: 'Add a thing', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false },
      role: { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' }, last_failure: null, max_seconds: 30, max_usd: null,
    },
  });

  /** What the stand-in server hands out and what it has heard. */
  const server = { jobs: [] as ClaimedJob<BuildPayload>[], discard: [] as string[], asked: [] as KeptAttempt[][], finished: [] as string[] };
  const answer = (path: string, body: string): unknown => {
    if (path === '/api/runner/hello') return { machine_id: 'm1', heartbeat_s: 15, lease_s: 60, resume: [], discard: server.discard };
    if (path === '/api/runner/claim') return { job: server.jobs.shift() ?? null };
    if (path === '/api/runner/heartbeat') return { commands: [] }; // never stops a job: that is not what is tested here
    if (path === '/api/runner/worktrees') {
      const { kept } = JSON.parse(body) as { kept: KeptAttempt[] };
      server.asked.push(kept);
      // Every attempt named is over, as a server would say of one it has ended.
      return { discard: kept.map((k) => ({ project: { key: k.project, main_branch: 'main' }, task_id: k.task_id, n: k.n })) };
    }
    const finished = /^\/api\/runner\/jobs\/([^/]+)\/finish$/.exec(path);
    if (finished) server.finished.push(finished[1]!);
    return { ok: true, stored: 0, size: 0, ignored: false };
  };

  const provider = busy();
  const runner = new Runner({
    server: 'http://server.test', home: join(root, 'runner'), tokenFile: join(root, 'token'), adapter: 'fake', engineerSlots: 2, testSlots: 0,
    pollMs: 10, heartbeatMs: 3_600_000, name: 'test', adapters: registryOf([provider.adapter]), sandbox: { platform: 'darwin' },
    fetch: async (url, init) => Response.json(answer(new URL(String(url)).pathname, String(init?.body ?? ''))),
  });
  t.after(async () => {
    await runner.stop();
    remote.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** Claims the next job and waits until the provider is working on it. */
  const start = async (taskId: string) => {
    server.jobs.push(job(taskId));
    const before = provider.runs.length;
    assert.ok(await runner.claimOne(), 'the job was claimed');
    await until(() => provider.runs.length > before, 'the provider did not start');
    return provider.runs[before]!;
  };
  return { runner, server, project, start };
}

test('a running job that the hello answer says to discard is stopped', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await w.runner.connect();
  const taken = await w.start('N-1');
  const other = await w.start('N-2');

  w.server.discard = ['job-N-1', 'job-not-here'];
  await w.runner.connect();

  await until(() => taken.signal.aborted, 'the discarded job was not stopped');
  await until(() => w.server.finished.includes('job-N-1'), 'the stopped job did not report');
  assert.equal(other.signal.aborted, false, 'a job that was not named goes on');
});

test('a heartbeat does not report the attempt of a running job as idle', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await w.runner.connect();
  const running = await w.start('N-1');
  // An attempt whose job is over: the heartbeat does ask about this one.
  const left = await createWorktree(w.runner['home'], w.project, 'N-9', 1);

  await w.runner.beat();

  assert.deepEqual(w.server.asked, [[{ project: 'N', task_id: 'N-9', n: 1 }]]);
  assert.equal(existsSync(left.dir), false, 'the ended attempt\'s folder is removed');
  assert.equal(existsSync(running.dir), true, 'the running attempt keeps its folder');
  assert.equal(running.signal.aborted, false);
});
