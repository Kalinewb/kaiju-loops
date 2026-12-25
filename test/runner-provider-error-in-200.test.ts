// Some gateways answer HTTP 200 with an `error` object and no text when the model behind them is down, busy or unpaid.
// That is not an AI that answered badly. The adapter runs against a small fake server on this machine; what the engine
// then does is driven with a fixed clock.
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
import { finishWork } from '../server/engine/report.ts';
import { refusedInRow } from '../server/engine/triage.ts';
import type { RolePayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const KEY = 'test-key-not-real';
const MODELS = [{ id: 'fake-strong', tier: 'strong' as const, label: 'Strong' }];
const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
const USAGE = { prompt_tokens: 120, completion_tokens: 7 };

/** A fake provider that answers every request with HTTP 200 and the same body. */
async function fake(t: TestContext, body: unknown, headers: Record<string, string> = {}) {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', ...headers });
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

/** The result of a run against a server that answers 200 with `body`. */
const answered = async (t: TestContext, body: unknown, headers: Record<string, string> = {}) => run((await fake(t, body, headers)).env);

test('a server fault or a missing model named in a 200 answer is env_failed, with the provider\'s message', async (t) => {
  for (const code of [500, 502, 503, 408, 404, '500', '502', '503', '408', '404']) {
    const result = await answered(t, { error: { code, message: `Trouble ${code} for ${KEY}` }, usage: USAGE });
    assert.equal(result.state, 'env_failed', `code ${JSON.stringify(code)}`);
    assert.equal(result.text, `Trouble ${code} for [key]`);
    assert.equal(result.limit, undefined);
    assert.equal(result.usage.tokensIn, 120);
    assert.equal(result.usage.tokensOut, 7);
  }
});

test('a refused key named in a 200 answer says how it came', async (t) => {
  for (const code of [401, 403]) {
    const result = await answered(t, { error: { code, message: 'No' } });
    assert.equal(result.state, 'env_failed');
    assert.match(result.text, new RegExp(`^The key was refused \\(error ${code} sent with HTTP 200 from 127\\.0\\.0\\.1:\\d+\\): No$`));
  }
});

test('429 and 402 in a 200 answer are limits; the reset time is the one Retry-After gives, or none', async (t) => {
  for (const [code, window, head] of [[429, 'rate', 'Rate limit'], ['429', 'rate', 'Rate limit'], [402, 'quota', 'Quota used up']] as const) {
    const before = Date.now();
    const given = await answered(t, { error: { code, message: `Slow down ${KEY}` }, usage: USAGE }, { 'retry-after': '600' });
    assert.equal(given.state, 'limit');
    assert.equal(given.limit?.window, window);
    assert.ok(given.limit!.resetsAt! >= before + 600_000 && given.limit!.resetsAt! <= Date.now() + 600_000);
    assert.match(given.text, new RegExp(`^${head} at 127\\.0\\.0\\.1:\\d+ \\(error ${code} sent with HTTP 200\\), retry after .+: Slow down \\[key\\]$`));
    assert.equal(given.limit?.tech, given.text);
    assert.equal(given.usage.tokensIn, 120);

    const without = await answered(t, { error: { code, message: 'Slow down' } });
    assert.equal(without.state, 'limit');
    assert.equal(without.limit?.window, window);
    assert.equal(without.limit?.resetsAt, undefined);
  }
});

test('insufficient_quota without a number is a used-up quota', async (t) => {
  for (const error of [{ message: 'No credit', code: 'insufficient_quota' }, { message: 'No credit', type: 'insufficient_quota' }]) {
    const result = await answered(t, { error });
    assert.equal(result.state, 'limit');
    assert.equal(result.limit?.window, 'quota');
    assert.equal(result.limit?.resetsAt, undefined);
    assert.match(result.text, /^Quota used up at 127\.0\.0\.1:\d+ \(error sent with HTTP 200\): No credit$/);
  }
});

test('an error without a code, one that is only a text and one inside the first choice are env_failed', async (t) => {
  const empty = { message: { role: 'assistant', content: '' }, finish_reason: 'error' };
  for (const body of [
    { error: { message: 'Provider overloaded' } },
    { error: { message: 'Provider overloaded', code: 'overloaded' } },
    { error: { message: 'Provider overloaded', code: 200 } },
    { error: 'Provider overloaded' },
    { error: 'Provider overloaded', choices: [empty] },
    { choices: [{ error: { code: 502, message: 'Provider overloaded' }, message: { content: null } }] },
    { choices: [{ ...empty, error: { message: 'Provider overloaded' } }] },
  ]) {
    const result = await answered(t, body);
    assert.equal(result.state, 'env_failed', JSON.stringify(body));
    assert.equal(result.text, 'Provider overloaded');
  }
});

test('a request the provider will not take, a refusal, no choices and a web page stay a failure of the work', async (t) => {
  const bad = await answered(t, { error: { code: 400, message: 'The request is too long' } });
  assert.equal(bad.state, 'error');
  assert.equal(bad.text, 'The request is too long');

  for (const [body, expected] of [
    [{ choices: [{ message: { content: null, refusal: 'I will not.' }, finish_reason: 'stop' }] }, /was not valid: it holds no text \(finish_reason stop\): I will not\./],
    [{ choices: [] }, /was not valid: it holds no text/],
    [{ choices: [], error: null }, /was not valid: it holds no text/],
    [{ choices: [], error: '  ' }, /was not valid: it holds no text/],
    ['<html>a web page</html>', /was not valid: it holds no text: <html>a web page/],
  ] as [unknown, RegExp][]) {
    const result = await answered(t, body);
    assert.equal(result.state, 'error', JSON.stringify(body));
    assert.match(result.text, expected);
  }
});

test('an answer with a text is used, also when an error stands beside it', async (t) => {
  const result = await answered(t, {
    error: { code: 502, message: 'One model failed' }, usage: USAGE,
    choices: [{ message: { content: 'Looks good.' }, finish_reason: 'stop', error: { message: 'Also here' } }],
  });
  assert.equal(result.state, 'ok');
  assert.equal(result.text, 'Looks good.');
});

test('after an overloaded answer sent with 200 the idea rests five minutes and no answer counts as refused', async (t) => {
  const server = await fake(t, { error: { code: 502, message: 'Provider overloaded' } });
  const remote = makeRemote(), base = tempDir('vibmngr-error-in-200-');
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

  const job = claim();
  assert.ok(job, 'a triage job was handed out');
  const result = await runRoleJob(env, job.payload as RolePayload);
  finishWork(ctx, m.machine_id, job.id, { result });

  assert.equal(result.outcome, 'env_failed');
  assert.equal(refusedInRow(s.db, 'N-2'), 0);
  const causes = all<{ cause_code: string }>(s.db, "SELECT cause_code FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  assert.deepEqual(causes.map((p) => p.cause_code), ['waiting_retry']);
  assert.equal(claim(), null, 'not at once');
  c.tick(5 * MINUTE - 1000);
  assert.equal(claim(), null, 'not before the five minutes are over');
  c.tick(1000);
  assert.ok(claim(), 'handed out after them');
});
