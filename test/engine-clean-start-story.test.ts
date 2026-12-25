// A build that was asked to go on from the kept work of a cut-off attempt and could not says so in the task's story, with
// the cause. A real server, a real runner and real git; only what the engineer does in its files is written by the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun, RunState } from '../runner/adapters/types.ts';
import { words } from '../shared/words.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { BuildPayload, BuildResult, CleanStart } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60 * 1000;
const PLAIN: Record<CleanStart, string> = {
  conflict: 'Attempt 2 could not use the unfinished work of the last try, because the project has changed in the same places since. It started from the beginning.',
  nothing_kept: 'Attempt 2 could not use the unfinished work of the last try, because it is not on this computer any more. It started from the beginning.',
  already_there: 'Attempt 2 did not need the unfinished work of the last try, because the project already has all of it.',
  failed: 'Attempt 2 could not use the unfinished work of the last try. It started from the beginning.',
};

type Step = (dir: string) => RunState;

async function world(t: { after(fn: () => unknown): void }) {
  const s = setup();
  const remote = makeRemote();
  pushCommit(remote.remote, { 'shared.txt': 'main\n' }, 'A file to work on');
  const home = tempDir('vibmngr-clean-start-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const steps: Step[] = [];
  const adapter = {
    ...fakeAdapter,
    async run(r: RoleRun): Promise<RoleResult> {
      const step = steps.shift();
      assert.ok(step, 'a run that the test did not expect');
      const state = step(r.cwd);
      return { text: '', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1, state, structured: { summary: 'Done.' }, ...(state === 'limit' ? { limit: { window: 'five_hour' as const, tech: 'test limit' } } : {}) };
    },
  };
  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', pollMs: 20, adapters: registryOf([adapter]) };
  config.sandbox = { available: () => false, allowUnsandboxed: true };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, checks: [{ cmd: 'true', expect: 'exit0' }], maxAttempts: 20 });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  const repo = join(home, 'repos', 'N');

  const w = {
    s, remote, repo, machineId,
    /** Lets every wait that is over in real life be over now (a usage limit). */
    rest: () => { s.db.exec(`UPDATE attempts SET ended_at = ended_at - ${DAY}; UPDATE jobs SET ended_at = ended_at - ${DAY}`); },
    /** The next build, run by the real runner. */
    async build(step: Step) {
      steps.push(step); w.rest();
      assert.equal(await runner.runOnce(), true, 'there was a job');
      assert.equal(steps.length, 0, 'the job was a build');
    },
    payload: () => JSON.parse(one<{ payload: string }>(s.db, "SELECT payload FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").payload) as BuildPayload,
    result: () => JSON.parse(one<{ result: string }>(s.db, "SELECT result FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").result) as BuildResult,
    lines: () => all<{ kind: string; text_tech: string; text_plain: string; data: string }>(s.db, "SELECT kind, text_tech, text_plain, data FROM events WHERE task_id='N-1' AND text_code='work_not_used' ORDER BY rowid"),
    outcomes: () => all<{ outcome: string | null }>(s.db, "SELECT outcome FROM attempts WHERE task_id='N-1' ORDER BY n").map((a) => a.outcome),
    /** The next job, taken as a runner would, to send a result the real runner never sends. */
    claim() {
      w.rest();
      const job = claimWork(s.app.engine, machineId, { free_engineer_slots: 1, free_test_slots: 1 });
      assert.ok(job, 'there was a job');
      return job.id;
    },
    finish: (jobId: string, result: object) => finishWork(s.app.engine, machineId, jobId, { result: result as BuildResult }),
  };
  return w;
}
type World = Awaited<ReturnType<typeof world>>;

/** Attempt 1 writes `shared.txt` and is cut off by a usage limit. */
const cutOff = (w: World) => w.build((dir) => { writeFileSync(join(dir, 'shared.txt'), 'the unfinished version\n'); return 'limit'; });
const conflicting = (w: World) => pushCommit(w.remote.remote, { 'shared.txt': 'the newer main version\n' }, 'Newer work');
const removeKept = (w: World) => {
  for (const ref of sh(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/attempts/N-1/', 'refs/unfinished/N-1/').split('\n').filter(Boolean)) sh(w.repo, 'update-ref', '-d', ref);
};

function assertOneLine(w: World, cause: CleanStart) {
  assert.equal(w.payload().resume, true, 'the server asked for the kept work');
  assert.equal(w.result().clean_start, cause);
  const [line, ...more] = w.lines();
  assert.equal(more.length, 0, 'written once');
  assert.equal(line.kind, 'assigned');
  assert.equal(line.text_plain, PLAIN[cause]);
  assert.equal(line.text_tech, words('work_not_used', { n: 2, cause }).tech);
  assert.deepEqual(JSON.parse(line.data), { attempt: 2 });
}

test('kept work that conflicts with the main line leaves the line with that cause', async (t) => {
  const w = await world(t);
  await cutOff(w);
  conflicting(w);
  await w.build(() => 'error');
  assertOneLine(w, 'conflict');
});

test('kept work that is not on the computer any more leaves the line with that cause', async (t) => {
  const w = await world(t);
  await cutOff(w);
  removeKept(w);
  await w.build(() => 'error');
  assertOneLine(w, 'nothing_kept');
});

test('a build that went on, and one that was never asked to, leave no line', async (t) => {
  const w = await world(t);
  await cutOff(w);
  assert.equal(w.payload().resume, undefined);
  assert.equal(w.result().clean_start, undefined);
  await w.build(() => 'error');
  assert.equal(w.result().resumed, true);
  assert.equal(w.result().clean_start, undefined);
  await w.build(() => 'error');
  assert.equal(w.payload().resume, undefined);
  assert.equal(w.result().clean_start, undefined);
  assert.deepEqual(w.lines(), []);
});

for (const state of ['error', 'timeout', 'limit'] as const) {
  test(`the line is there also when that attempt ends in "${state}"`, async (t) => {
    const w = await world(t);
    await cutOff(w);
    conflicting(w);
    await w.build(() => state);
    assert.equal(w.result().outcome, state);
    assertOneLine(w, 'conflict');
  });
}

test('a value that is not a known cause is left out, and the result is still accepted', () => {
  for (const clean_start of ['gone', 7, null, ['conflict']]) {
    const parsed = parseResult('build', { outcome: 'error', files_changed: [], clean_start });
    assert.ok(parsed.ok);
    assert.equal('clean_start' in parsed.value, false, JSON.stringify(clean_start));
  }
  const known = parseResult('build', { outcome: 'error', files_changed: [], clean_start: 'failed' });
  assert.ok(known.ok);
  assert.equal((known.value as BuildResult).clean_start, 'failed');
});

test('an unknown value sent to the server is accepted and leaves no line', async (t) => {
  const w = await world(t);
  await cutOff(w);
  const job = w.claim();
  assert.equal(w.payload().resume, true);
  assert.equal(w.finish(job, { outcome: 'error', files_changed: [], clean_start: 7 }).ignored, false);
  assert.deepEqual(w.outcomes(), ['limit', 'checks_failed']);
  assert.deepEqual(w.lines(), []);
});

test('a cause for a job that had not asked to go on is ignored', async (t) => {
  const w = await world(t);
  const job = w.claim();
  assert.equal(w.payload().resume, undefined);
  assert.equal(w.finish(job, { outcome: 'error', files_changed: [], clean_start: 'conflict' }).ignored, false);
  assert.deepEqual(w.lines(), []);
});

test('the same result sent twice makes one line', async (t) => {
  const w = await world(t);
  await cutOff(w);
  const job = w.claim();
  const result = { outcome: 'error', files_changed: [], clean_start: 'failed' };
  assert.equal(w.finish(job, result).ignored, false);
  assert.equal(w.finish(job, result).ignored, true);
  assert.equal(w.lines().length, 1);
  assert.equal(w.lines()[0].text_plain, PLAIN.failed);
});

test("the moves the owner reads show the line after the earlier one that says a try went on", async (t) => {
  const w = await world(t);
  await cutOff(w);
  await w.build(() => 'limit'); // attempt 2 goes on, and is cut off too
  removeKept(w);
  await w.build(() => 'error');
  await w.s.login();
  const res = await w.s.call('GET', '/api/now?since=0');
  assert.equal(res.status, 200);
  const plain = (res.json as { moves: { text: { plain: string } }[] }).moves.map((m) => m.text.plain);
  const wentOn = plain.findIndex((p) => p.endsWith('It goes on from where the last try was cut off.'));
  const clean = plain.findIndex((p) => p.endsWith(PLAIN.nothing_kept.replace('Attempt 2', 'Attempt 3')));
  assert.ok(wentOn >= 0 && clean >= 0, plain.join('\n'));
  assert.ok(clean < wentOn, 'the newest move comes first');
});
