// A review that does not decide (a usage limit, a failed run, a lost lease) throws nothing away: the built and tested
// commit is kept and reviewed again. The server is real (over HTTP), the runner is real, the provider is the fake one
// with its review runs scripted here. Time passes on the server's clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { createJoinCode, endedAttempts } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { makeRemote, remoteMain, sh, tempDir } from './helpers/git.ts';
import { addTask, all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const HOUR = 60 * MIN;
const BODY = `Make built.txt.\nFAKE-SCRIPT: ${JSON.stringify({ build: { files: [{ path: 'built.txt', content: 'built\n' }], commit: 'Add built.txt' } })}`;

/** What the next review runs do; a run with nothing left here passes. */
type Review = 'limit' | 'error' | 'refuse';

async function world() {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  let ahead = 0;
  const now = () => Date.now() + ahead;
  s.app.engine.now = now;
  const resetsAt = now() + 8 * HOUR;
  const script: Review[] = [];
  /** The commit each review run looked at. */
  const reviewed: string[] = [];
  const usage = { tokensIn: 1, tokensOut: 1, costEstimated: false };
  const scripted = (kind: string): ProviderAdapter => ({
    ...fakeAdapter,
    kind,
    async run(run): Promise<RoleResult> {
      if ((run.output?.schema as { title?: string } | undefined)?.title !== 'review') return fakeAdapter.run(run);
      reviewed.push(sh(run.cwd, 'rev-parse', 'HEAD'));
      const next = script.shift();
      if (next === 'limit') return { state: 'limit', text: '', usage, limitsSeen: [], durationMs: 0, limit: { window: 'five_hour', resetsAt, tech: 'the plan limit was reached' } };
      if (next === 'error') return { state: 'error', text: 'the reviewer broke off', usage, limitsSeen: [], durationMs: 0 };
      if (next === 'refuse') return { state: 'ok', text: '', usage, limitsSeen: [], durationMs: 0, structured: { pass: false, summary: 'Wrong.', findings: [{ severity: 'blocking', text: 'This is wrong.' }] } };
      return fakeAdapter.run(run);
    },
  });
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', adapters: registryOf([scripted('fake'), scripted('openai-compat')]),
    // The sandbox has its own tests, and not every machine can start one.
    sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, body: BODY, files: ['built.txt'], engineersMax: 1 });
  await s.login();
  let runner = new Runner(config);
  const runners = [runner];
  const close = async () => {
    for (const r of runners) await r.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };

  const dir = join(home, 'worktrees', 'N', 'N-1-a1');
  const clone = join(home, 'repos', 'N');
  return {
    s, remote, script, reviewed, resetsAt, dir, clone, machineId, close,
    now,
    pass: (ms: number) => { ahead += ms; },
    run: () => runner.runOnce(),
    beat: () => runner.beat(),
    /** The runner process is stopped and a new one started on the same folder. */
    async restart() { await runner.stop(); runner = new Runner(config); runners.push(runner); },
    /** Build and tests: the change now waits for its review. */
    async build() {
      assert.equal(await runner.runOnce(), true, 'the build');
      assert.equal(await runner.runOnce(), true, 'the tests');
      return one<{ head_sha: string }>(s.db, 'SELECT head_sha FROM attempts').head_sha;
    },
    task: () => one<{ stage: string; attempts_count: number }>(s.db, "SELECT stage, attempts_count FROM tasks WHERE id='N-1'"),
    attempts: () => all<{ n: number; outcome: string | null; counted: number; head_sha: string }>(s.db, "SELECT * FROM attempts WHERE task_id='N-1' ORDER BY n"),
    jobs: (kind: string) => all<{ state: string; attempt_id: string }>(s.db, 'SELECT * FROM jobs WHERE kind=? ORDER BY created_at, rowid', kind),
    wait: (id = 'N-1') => one<{ phase: string; cause_code: string; cause_tech: string; cause_plain: string }>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id),
    async detail() { return (await s.call('GET', '/api/tasks/N-1')).json as { status: { tech: string; plain: string }; stuck?: unknown; problem?: unknown }; },
    hasBranch: () => sh(clone, 'for-each-ref', 'refs/heads/loop/N-1-a1') !== '',
    keptRefs: () => sh(clone, 'for-each-ref', '--format=%(objectname)', 'refs/attempts/N-1').split('\n').filter(Boolean),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** A Reviewer on the AI provider 'pv-a', with a second one, 'pv-b', to move to. The engineers stay on the computer's own. */
function addReviewer(w: World) {
  for (const id of ['pv-a', 'pv-b']) w.s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,'openai-compat',?,'http://127.0.0.1:1/v1','[]',?)").run(id, id, w.now());
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('rev','p1','reviewer','Rae','pv-a')").run();
}

/** The commit is on the main line, after one build and in one attempt. */
function assertMerged(w: World, head: string) {
  assert.equal(w.task().stage, 'merged');
  assert.equal(remoteMain(w.remote.remote), head, 'the commit that was built is the one merged');
  assert.equal(w.jobs('build').length, 1, 'one build in all');
  assert.deepEqual(w.attempts().map((a) => a.outcome), ['merged']);
}

/** The change is still there to be reviewed: nothing ended, nothing counted, the files kept. */
function assertKept(w: World, head: string) {
  assert.equal(w.task().stage, 'review');
  assert.equal(w.task().attempts_count, 0);
  assert.deepEqual(w.attempts().map((a) => [a.outcome, a.head_sha]), [[null, head]]);
  assert.equal(w.jobs('review').at(-1)!.state, 'queued');
  assert.ok(existsSync(w.dir), 'the worktree stays');
  assert.ok(w.hasBranch(), 'the branch stays');
}

test('a limit in the review keeps the change: nothing is counted, the card says until when, and the same commit is merged after the reset', async (t) => {
  const w = await world(); t.after(w.close);
  w.script.push('limit');
  const head = await w.build();
  assert.equal(await w.run(), true, 'the review that hits the limit');
  assertKept(w, head);

  const until = timeOfDay(w.resetsAt);
  assert.equal(w.wait().phase, 'waiting_limit');
  assert.equal(w.wait().cause_tech, `provider limit (five_hour) until ${until}`);
  assert.equal(w.wait().cause_plain, `Waiting for the AI plan's usage limit to reset at ${until}.`);
  const card = await w.detail();
  assert.ok(card.status.tech.includes(`provider limit (five_hour) until ${until}`), card.status.tech);
  assert.ok(card.status.plain.includes(`usage limit to reset at ${until}`), card.status.plain);
  assert.equal(card.problem, undefined, 'nothing has failed');
  const moved = one<{ text_tech: string; text_plain: string }>(w.s.db, "SELECT * FROM events WHERE text_code='review_limit'");
  assert.match(moved.text_tech, /five_hour/);
  assert.ok(moved.text_plain.includes(`will be reviewed after ${until}`), moved.text_plain);
  assert.match(moved.text_plain, /does not count against the task/);

  w.pass(HOUR);
  assert.equal(await w.run(), false, 'nothing is reviewed before the reset');
  assert.equal(w.jobs('review').at(-1)!.state, 'queued');
  w.pass(7 * HOUR);
  // With every engineer busy at the reset, the card stops naming a time that has passed.
  assert.equal(claimWork(w.s.app.engine, w.machineId, { free_engineer_slots: 0, free_test_slots: 0 }), null);
  assert.equal(w.wait().cause_code, 'waiting_review');
  assert.equal(await w.run(), true, 'the review');
  assert.equal(await w.run(), true, 'the merge');
  assert.deepEqual(w.reviewed, [head, head]);
  assertMerged(w, head);
  assert.equal(w.task().attempts_count, 0);
});

test('a task that waits for a limit is not called stuck, holds no engineer, and no other task changes its files', async (t) => {
  const w = await world(); t.after(w.close);
  addReviewer(w);
  w.script.push('limit');
  const head = await w.build();
  await w.run();
  // Added after the first task has started, so that the one engineer took that one.
  addTask(w.s.db, 'N-2', 2, { files: ['built.txt'], body: BODY, priority: 'critical' });
  addTask(w.s.db, 'N-3', 3, { files: ['other.txt'], body: BODY });

  assert.equal(await w.run(), true, 'the one engineer is free for other work');
  assert.equal(one<{ task_id: string }>(w.s.db, "SELECT task_id FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").task_id, 'N-3');
  assert.equal(one<{ stage: string }>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'ready');
  assert.equal(w.wait('N-2').cause_code, 'waiting_overlap');

  // Longer than the hours a stage may take before a task is called stuck.
  w.pass(5 * HOUR);
  assert.equal((await w.detail()).stuck, undefined);
  const card = (await w.s.call('GET', `/api/now?since=${w.now() - HOUR}`)).json.cards.find((c: { id: string }) => c.id === 'N-1');
  assert.equal(card.stuck, undefined);
  assertKept(w, head);

  // Once the limit is over, the hours spent waiting for it are still not held against the task.
  w.s.db.prepare("UPDATE phases SET ended_at=? WHERE task_id='N-1' AND ended_at IS NULL").run(w.now());
  w.s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, started_at) VALUES ('after','N-1','p1','review',?)").run(w.now());
  assert.equal((await w.detail()).stuck, undefined);
  // The same hours with no limit in them would be.
  w.s.db.prepare("DELETE FROM phases WHERE task_id='N-1' AND phase='waiting_limit'").run();
  assert.ok((await w.detail()).stuck);
});

test('failed review runs keep the change up to the cap, limits not counted, and one more ends it', async (t) => {
  const w = await world(); t.after(w.close);
  w.script.push('error', 'limit', 'error', 'error', 'error');
  const head = await w.build();

  await w.run();
  assertKept(w, head);
  assert.equal(w.wait().cause_code, 'waiting_retry_kept');
  w.pass(5 * MIN - 5_000);
  assert.equal(await w.run(), false, 'it rests before the next run');
  assert.equal(w.wait().cause_code, 'waiting_retry_kept');
  w.pass(5_000);
  await w.run(); // the limit
  assertKept(w, head);
  w.pass(8 * HOUR);
  await w.run(); // the second failure
  assertKept(w, head);
  w.pass(5 * MIN);
  await w.run(); // the third
  assertKept(w, head);
  const moved = all<{ text_plain: string }>(w.s.db, "SELECT text_plain FROM events WHERE text_code='review_retry'");
  assert.equal(moved.length, 3);
  assert.match(moved[0].text_plain, /finished change is kept/);

  w.pass(5 * MIN);
  await w.run(); // the fourth
  assert.deepEqual(w.attempts().map((a) => [a.outcome, a.counted]), [['env_failed', 0]]);
  assert.equal(w.task().stage, 'ready');
  assert.equal(w.task().attempts_count, 0);
  assert.equal(w.jobs('review').filter((j) => j.state === 'queued').length, 0);
  assert.deepEqual(w.reviewed, [head, head, head, head, head]);

  await w.beat();
  assert.equal(existsSync(w.dir), false, 'the ended attempt is cleared away');
  assert.equal(w.hasBranch(), false);
  assert.deepEqual(w.keptRefs(), [head], 'and its commit is kept');
});

test('a refusal ends the attempt and discards the change, as before', async (t) => {
  const w = await world(); t.after(w.close);
  w.script.push('refuse');
  const head = await w.build();
  await w.run();
  assert.deepEqual(w.attempts().map((a) => [a.outcome, a.counted]), [['review_blocked', 1]]);
  assert.equal(w.task().stage, 'ready');
  assert.equal(w.task().attempts_count, 1);
  assert.equal(existsSync(w.dir), false);
  assert.equal(w.hasBranch(), false);
  assert.deepEqual(w.keptRefs(), [head]);
});

for (const [name, lose] of [['its worktree', false], ['neither its worktree nor its branch', true]] as const) {
  test(`a runner started again, with ${name}, still reviews the same commit`, async (t) => {
    const w = await world(); t.after(w.close);
    w.script.push('limit');
    const head = await w.build();
    await w.run();
    await w.restart();
    if (lose) {
      rmSync(w.dir, { recursive: true, force: true });
      sh(w.clone, 'worktree', 'prune');
      sh(w.clone, 'branch', '-D', 'loop/N-1-a1');
    }
    w.pass(8 * HOUR);
    assert.equal(await w.run(), true);
    assert.equal(await w.run(), true);
    assert.deepEqual(w.reviewed, [head, head]);
    assertMerged(w, head);
  });
}

test('moving the Reviewer to another AI provider lets the review go on before the reset', async (t) => {
  const w = await world(); t.after(w.close);
  addReviewer(w);
  w.script.push('limit');
  const head = await w.build();
  await w.run();
  assert.equal(await w.run(), false, 'the Reviewer\'s provider is at its limit');

  w.s.db.prepare("UPDATE people SET provider_id='pv-b' WHERE id='rev'").run();
  assert.equal(await w.run(), true, 'the review, at once');
  const last = one<{ payload: string }>(w.s.db, "SELECT payload FROM jobs WHERE kind='review' ORDER BY rowid DESC LIMIT 1");
  assert.equal((JSON.parse(last.payload) as { provider_id: string }).provider_id, 'pv-b');
  assert.equal(await w.run(), true, 'the merge');
  assertMerged(w, head);
});

test('Stop while the change waits for its review ends the attempt and clears it away, keeping the commit', async (t) => {
  const w = await world(); t.after(w.close);
  w.script.push('limit');
  const head = await w.build();
  await w.run();
  await w.beat();
  assert.ok(existsSync(w.dir), 'a heartbeat leaves the worktree of an open attempt alone');

  const stopped = await w.s.call('POST', '/api/tasks/N-1/stop');
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(w.task().stage, 'held');
  assert.deepEqual(w.attempts().map((a) => [a.outcome, a.counted]), [['stopped', 0]]);
  assert.equal(w.jobs('review').filter((j) => j.state === 'queued' || j.state === 'leased').length, 0);
  await w.beat();
  assert.equal(existsSync(w.dir), false);
  assert.equal(w.hasBranch(), false);
  assert.deepEqual(w.keptRefs(), [head]);

  w.pass(8 * HOUR);
  assert.equal(await w.run(), false, 'nothing starts for a stopped task');
});

test('a lost lease during a review keeps the change, and the same commit is reviewed when the computer is back', async (t) => {
  const w = await world(); t.after(w.close);
  const head = await w.build();
  const job = claimWork(w.s.app.engine, w.machineId, { free_engineer_slots: 1, free_test_slots: 1 });
  assert.equal(job?.payload.kind, 'review'); // taken and never answered
  w.pass(w.s.app.engine.leaseMs + 1000);
  assert.equal(expireLeases(w.s.app.engine).length, 1);
  assertKept(w, head);
  assert.equal(w.wait().phase, 'asleep');

  assert.equal(await w.run(), false, 'it rests before the next run');
  assert.equal(w.wait().cause_code, 'waiting_retry_kept');
  w.pass(5 * MIN);
  assert.equal(await w.run(), true, 'the review');
  assert.equal(await w.run(), true, 'the merge');
  assertMerged(w, head);
});

test('only attempts that are over and are this computer\'s own are cleared away', async (t) => {
  const w = await world(); t.after(w.close);
  await w.build();
  const kept = [{ project: 'N', task_id: 'N-1', n: 1 }, { project: 'N', task_id: 'N-9', n: 1 }, { project: 'X', task_id: 'N-1', n: 1 }];
  assert.deepEqual(endedAttempts(w.s.db, w.machineId, kept), [], 'the attempt is open');
  w.s.db.prepare("UPDATE attempts SET ended_at=?, outcome='stopped'").run(w.now());
  assert.deepEqual(endedAttempts(w.s.db, w.machineId, kept), [{ project: { key: 'N', main_branch: 'main' }, task_id: 'N-1', n: 1 }]);
  assert.deepEqual(endedAttempts(w.s.db, 'another-computer', kept), []);
});
