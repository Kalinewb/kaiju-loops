// A provider whose server is down, out of credit or without the model is not an AI that answered badly. The adapter
// runs against a small fake server on this machine; what the engine then does is driven with a fixed clock.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { createOpenAiCompatAdapter } from '../runner/adapters/openai-compat.ts';
import { RunnerHome } from '../runner/git.ts';
import { runRoleJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { claimWork } from '../server/engine/claim.ts';
import { LIMIT_FALLBACK_MS } from '../server/engine/hold.ts';
import { finishWork } from '../server/engine/report.ts';
import { refusedInRow } from '../server/engine/triage.ts';
import type { RoleJobResult, RolePayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const KEY = 'test-key-not-real';
const MODELS = [{ id: 'fake-strong', tier: 'strong' as const, label: 'Strong' }];
const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;

/** A fake provider that answers every request the same way. */
async function fake(t: TestContext, status: number, body: unknown, headers: Record<string, string> = {}) {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { address, env: { OPENAI_BASE_URL: address, OPENAI_API_KEY: KEY } as Record<string, string> };
}

/** One run of the adapter. Neither its result nor its log may hold the key. */
async function run(env: Record<string, string>) {
  const log: string[] = [];
  const result = await createOpenAiCompatAdapter({ models: MODELS }).run({
    runId: 'run-1', cwd: '/nowhere', system: 'You review changes.', prompt: 'Review this.', model: 'fake-strong', effort: 'medium',
    access: { mode: 'read', writable: [], tools: ['read'], network: false },
    budget: { maxSeconds: 30 }, env, signal: new AbortController().signal, log: (c) => log.push(c),
    spawn: () => { throw new Error('this adapter must never start a process'); },
  });
  assert.ok(!JSON.stringify(result).includes(KEY), `the key is in the result: ${JSON.stringify(result)}`);
  assert.ok(!log.join('').includes(KEY), `the key is in the log: ${log.join('')}`);
  return result;
}

test('a server that is down, too slow or without the model is env_failed, with its own message', async (t) => {
  for (const status of [500, 502, 503, 504, 529, 408, 404]) {
    const server = await fake(t, status, { error: { message: `Trouble ${status} for ${KEY}` } });
    const result = await run(server.env);
    assert.equal(result.state, 'env_failed', `HTTP ${status}`);
    assert.equal(result.text, `Trouble ${status} for [key]`);
    assert.equal(result.limit, undefined);
  }
});

test('402 is a used-up quota; the reset time is the one Retry-After gives, or none', async (t) => {
  const server = await fake(t, 402, { error: { message: `No credit left for ${KEY}` } }, { 'retry-after': '600' });
  const before = Date.now();
  const given = await run(server.env);
  assert.equal(given.state, 'limit');
  assert.equal(given.limit?.window, 'quota');
  assert.ok(given.limit!.resetsAt! >= before + 600_000 && given.limit!.resetsAt! <= Date.now() + 600_000);
  assert.match(given.text, /^Quota used up at 127\.0\.0\.1:\d+ \(HTTP 402\), retry after .+: No credit left for \[key\]$/);
  assert.equal(given.limit?.tech, given.text);

  const without = await run((await fake(t, 402, '')).env);
  assert.equal(without.state, 'limit');
  assert.equal(without.limit?.window, 'quota');
  assert.equal(without.limit?.resetsAt, undefined);
  assert.match(without.text, /\(HTTP 402\): no message$/);
});

test('a request the server will not take stays a failure of the work', async (t) => {
  for (const status of [400, 422]) {
    const result = await run((await fake(t, status, { error: { message: 'The request is too long' } })).env);
    assert.equal(result.state, 'error', `HTTP ${status}`);
    assert.equal(result.text, 'The request is too long');
  }
});

/** A running loop whose product manager uses a provider answering `status`, with one task in triage (N-2). */
async function world(t: TestContext, status: number) {
  const server = await fake(t, status, { error: { message: 'Not now' } });
  const remote = makeRemote(), base = tempDir('vibmngr-fault-');
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  t.after(() => { s.close(); remote.close(); rmSync(base, { recursive: true, force: true }); });
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { repoUrl: remote.remote });
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES ('v1','openai-compat','API',?,?,?)")
    .run(server.address, JSON.stringify(MODELS), c.now);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort) VALUES ('pm1','p1','pm','Product manager','v1','strong','medium')").run();
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  c.tick(5000);
  const env: JobEnv = {
    home: new RunnerHome(join(base, 'runner')), adapters: registryOf([createOpenAiCompatAdapter({ models: MODELS })]), defaultAdapter: null,
    secrets: server.env, hide: [], emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' },
  };
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  /** Hands out the triage job, runs it on the runner and reports what came of it. */
  const round = async (): Promise<RoleJobResult> => {
    const job = claim();
    assert.ok(job, 'a triage job was handed out');
    const result = await runRoleJob(env, job.payload as RolePayload);
    finishWork(ctx, m.machine_id, job.id, { result });
    return result;
  };
  const causes = () => all<{ cause_code: string }>(s.db, "SELECT cause_code FROM phases WHERE task_id='N-2' AND ended_at IS NULL").map((p) => p.cause_code);
  return { s, c, claim, round, causes };
}

test('after a 503 the idea rests five minutes and no answer counts as refused', async (t) => {
  const w = await world(t, 503);
  const result = await w.round();
  assert.equal(result.outcome, 'env_failed');
  assert.equal(refusedInRow(w.s.db, 'N-2'), 0);
  assert.deepEqual(w.causes(), ['waiting_retry']);
  assert.equal(w.claim(), null, 'not at once');
  w.c.tick(5 * MINUTE - 1000);
  assert.equal(w.claim(), null, 'not before the five minutes are over');
  w.c.tick(1000);
  assert.ok(w.claim(), 'handed out after them');
});

test('after a 402 the idea waits for the usage limit and no answer counts as refused', async (t) => {
  const w = await world(t, 402);
  const result = await w.round();
  assert.equal(result.outcome, 'limit');
  assert.equal(refusedInRow(w.s.db, 'N-2'), 0);
  assert.deepEqual(w.causes(), ['waiting_limit']);
  w.c.tick(LIMIT_FALLBACK_MS - 1000);
  assert.equal(w.claim(), null, 'held by the limit');
  w.c.tick(1000);
  assert.ok(w.claim(), 'handed out once the limit is over');
});
