// A provider adapter that breaks off with an error in the middle of a run has still run: the run is recorded, with its
// role and times and no cost, and an engineer that broke off counts as one that started. A run the sandbox refused never
// started and is not recorded. A real server, a real runner and real git; only the provider's runs are written by the test.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun, RunState } from '../runner/adapters/types.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60 * 1000;
const KEY = 'sk-test-secret-1234';
const BROKE = 'The connection broke off';
const BODY = `Make built.txt.\nFAKE-SCRIPT: ${JSON.stringify({ build: { files: [{ path: 'built.txt', content: 'built\n' }], commit: 'Add built.txt' } })}`;

interface Row { attempt_id: string | null; task_id: string | null; role: string; state: string; model_id: string | null; effort: string | null; started_at: number; ended_at: number; cost_usd: number | null; cost_estimated: number; tokens_in: number; tokens_out: number }
type Run = (r: RoleRun) => Promise<RoleResult>;

const ended = (state: RunState): RoleResult => ({ text: '', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1, state, structured: { summary: 'Done.' } });
const throws = (message = BROKE): Run => async () => { throw new Error(message); };
/** An engineer that writes `path` and then ends as `then` does. */
const writes = (path: string, then: Run): Run => async (r) => { writeFileSync(join(r.cwd, path), `${path}\n`); return then(r); };
const limit: Run = async () => ({ ...ended('limit'), limit: { window: 'five_hour', tech: 'test limit' } });

async function world(t: TestContext) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-run-on-throw-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** What the next runs do, in order. With none left, the fake provider does the work. */
  const next: Run[] = [];
  const seen: { model: string; effort: string; status: string }[] = [];
  const adapter = {
    ...fakeAdapter,
    async run(r: RoleRun): Promise<RoleResult> {
      seen.push({ model: r.model, effort: r.effort, status: existsSync(join(r.cwd, '.git')) ? sh(r.cwd, 'status', '--porcelain') : '' });
      return (next.shift() ?? fakeAdapter.run)(r);
    },
  };
  const sandbox = { available: () => false, allowUnsandboxed: true };
  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', pollMs: 20, adapters: registryOf([adapter]), sandbox };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, body: BODY, files: ['built.txt'], maxAttempts: 20 });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });

  const w = {
    s, runner, next, seen, sandbox,
    /** Runs the next job, with every wait that is over in real life over now. */
    async job() {
      s.db.exec(`UPDATE attempts SET ended_at = ended_at - ${DAY}; UPDATE jobs SET ended_at = ended_at - ${DAY}`);
      assert.equal(await runner.runOnce(), true, 'there was a job');
    },
    /** Puts the task before the product manager, so that the next job is theirs. */
    triage() {
      s.db.prepare("UPDATE tasks SET stage='triage', source='idea', source_ref='i1' WHERE id='N-1'").run();
      s.db.prepare("INSERT INTO ideas (id, project_id, text, state, task_ids, created_at) VALUES ('i1','p1','Make a file','shaping','[\"N-1\"]',?)").run(Date.now());
    },
    rows: () => all<Row>(s.db, 'SELECT * FROM model_runs ORDER BY rowid'),
    lastJob: () => one<{ id: string; kind: string; state: string; attempt_id: string | null; payload: string }>(s.db, 'SELECT * FROM jobs ORDER BY rowid DESC LIMIT 1'),
    log: (id: string) => readFileSync(join(s.dir, 'logs', id, 'job.log'), 'utf8'),
  };
  return w;
}

function assertOneRow(rows: Row[], role: string, state: string, run: { model: string; effort: string }) {
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row!.role, role);
  assert.equal(row!.state, state);
  assert.equal(row!.model_id, run.model);
  assert.equal(row!.effort, run.effort);
  assert.ok(row!.started_at > 0 && row!.ended_at >= row!.started_at, 'a start and an end');
  assert.equal(row!.cost_usd, null);
  assert.equal(row!.cost_estimated, 0);
  assert.equal(row!.tokens_in + row!.tokens_out, 0);
}

test('an engineer that writes a file and then throws leaves one run for its attempt, and the job fails as before', async (t) => {
  const w = await world(t);
  w.next.push(writes('one.txt', throws()));
  await w.job();
  const job = w.lastJob();
  assertOneRow(w.rows(), 'build', 'error', w.seen[0]!);
  assert.equal(w.rows()[0]!.attempt_id, job.attempt_id);
  assert.equal(job.state, 'failed');
  assert.ok(w.log(job.id).includes(`runner error: ${BROKE}`));
});

test('an engineer that went on from kept work and threw was started: the next attempt starts clean', async (t) => {
  const w = await world(t);
  w.next.push(writes('one.txt', limit), writes('two.txt', throws()), async () => ended('error'));
  await w.job();
  await w.job();
  assert.equal((JSON.parse(w.lastJob().payload) as BuildPayload).resume, true, 'attempt 2 goes on');
  assert.match(w.seen[1]!.status, /one\.txt/);
  await w.job();
  assert.equal((JSON.parse(w.lastJob().payload) as BuildPayload).resume, undefined, 'attempt 3 is not asked to go on');
  assert.equal(w.seen[2]!.status, '', 'and starts clean');
});

test('a review whose adapter throws leaves one run of the review', async (t) => {
  const w = await world(t);
  await w.job(); // the build
  await w.job(); // the tests
  w.next.push(throws());
  await w.job();
  assert.equal(w.lastJob().kind, 'review');
  assertOneRow(w.rows().filter((r) => r.role !== 'build'), 'review', 'error', w.seen.at(-1)!);
});

test("a product manager's job whose adapter throws leaves one run of the product manager", async (t) => {
  const w = await world(t);
  w.triage();
  w.next.push(throws());
  await w.job();
  assert.equal(w.lastJob().kind, 'role');
  assertOneRow(w.rows(), 'pm', 'error', w.seen[0]!);
});

test('a run for which the sandbox cannot be made leaves no run', async (t) => {
  const w = await world(t);
  await w.runner.connect();
  w.sandbox.allowUnsandboxed = false;
  await w.job();
  assert.equal(w.seen.length, 0, 'no engineer started');
  assert.deepEqual(w.rows(), []);
  assert.equal(one<{ outcome: string }>(w.s.db, 'SELECT outcome FROM attempts').outcome, 'env_failed');
});

test('a run whose Spawner refuses to start anything leaves no run', { skip: process.platform !== 'linux' }, async (t) => {
  const w = await world(t);
  w.triage();
  w.sandbox.allowUnsandboxed = false;
  w.next.push(async (r) => { r.spawn('true', [], {}); return ended('ok'); });
  await w.job();
  assert.equal(w.seen.length, 1, 'the adapter was called, and its Spawner refused');
  assert.deepEqual(w.rows(), []);
  const job = w.lastJob();
  assert.match(w.log(job.id), /The AI was not started/);
  assert.equal(JSON.parse(one<{ result: string }>(w.s.db, 'SELECT result FROM jobs WHERE id=?', job.id).result).outcome, 'env_failed');
});

test('a run that was stopped and then throws is recorded as stopped', async (t) => {
  const w = await world(t);
  let began!: () => void;
  const started = new Promise<void>((done) => { began = done; });
  w.next.push((r) => new Promise((_done, fail) => { r.signal.addEventListener('abort', () => fail(new Error(BROKE))); began(); }));
  assert.ok(await w.runner.claimOne());
  await started;
  await w.runner.stop();
  assertOneRow(w.rows(), 'build', 'aborted', w.seen[0]!);
});

test('a run that returns is still recorded once', async (t) => {
  const w = await world(t);
  await w.job();
  assert.deepEqual(w.rows().map((r) => [r.role, r.state]), [['build', 'ok']]);
});

test("a key in the error's text is in no stored row and no log", async (t) => {
  const w = await world(t);
  process.env.ANTHROPIC_API_KEY = KEY;
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  w.next.push(throws(`Refused ${KEY}`));
  await w.job();
  assert.equal(w.rows().length, 1);
  const tables = all<{ name: string }>(w.s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  const rows = tables.map((x) => JSON.stringify(all(w.s.db, `SELECT * FROM "${x.name}"`)));
  const logs = join(w.s.dir, 'logs');
  const files = readdirSync(logs).flatMap((id) => readdirSync(join(logs, id)).map((f) => readFileSync(join(logs, id, f), 'utf8')));
  const stored = [...rows, ...files].join('\n');
  assert.ok(!stored.includes(KEY));
  assert.ok(stored.includes('Refused ***'), 'the error itself was kept, with the key hidden');
});
