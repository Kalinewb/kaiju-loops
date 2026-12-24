// A local AI server takes any word as its key, also 'test' or 'exit'. The commands, files and ids in a role's answer are
// what the server works with, so there only a key of 8 characters or more is hidden. Elsewhere every key is.
// Every value here is made up. No model and no network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { hideResult } from '../runner/hide-report.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { GOALS_SCHEMA } from '../server/engine/roles/goals.ts';
import { LEAD_SCHEMA } from '../server/engine/roles/lead.ts';
import { PM_SCHEMA, applyTriage } from '../server/engine/roles/pm.ts';
import { READ_SCHEMA, readSetupSuggestions } from '../server/engine/roles/setup.ts';
import { SPLIT_SCHEMA, readSplit } from '../server/engine/roles/split.ts';
import type { JobResult } from '../shared/runner-api.ts';
import { joinMachine, makeCtx, clock, one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const hide = <T>(answer: T, keys: string[], schema?: object): T =>
  (hideResult('role', { outcome: 'ok', answer } as JobResult, keys, schema) as unknown as { answer: T }).answer;

const LONG = 'zq8-made-up-key';

/** A product manager's answer with `w` in every command, expectation, file and in the goal, and `t` in the reason. */
const pm = (w: string, t = w) => ({
  decision: 'now', size: 'S', risk: 'low', priority: 'high', priority_reason: `The ${t} run is first.`,
  checks: [{ cmd: `npm ${w}`, expect: 'exit0' }, { cmd: `npm run ${w}`, expect: `contains:all ${w}s passed` }],
  files: [`${w}/a.${w}.ts`], goal: `goal-${w}`,
});

const split = (w: string, t = w) => ({
  can_split: true, reason: `Each ${t} part stands alone.`,
  children: ['one', 'two'].map((part) => ({
    title: `The ${t} part ${part}`, body: `Write the ${t} of part ${part}.`,
    checks: [{ cmd: `npm ${w} -- ${part}`, expect: `contains:${w} ${part} passed` }], files: [`${w}/${part}.ts`],
  })),
});

const read = (w: string, t = w) => ({
  tools: `Node with ${t} tools.`, how_to_test: `By its ${t} run.`, release: 'By hand.', activity: 'Busy.',
  checks: [{ cmd: `npm ${w}`, expect: 'exit0' }, { cmd: `npm run ${w}`, expect: `contains:all ${w}s passed` }],
  stage: 'development', sensitive_areas: [`server/${w}`, `${w}.config.json`], install: `npm ci --${w}`,
});

const lead = (w: string, t = w) => ({
  updates: [{
    id: `${w}-4`, why: `The ${t} comes first.`, priority: null, priority_reason: `Because of the ${t}.`, model_tier: null, effort: null,
    allow_test_edits: null, deps: [`${w}-2`, `${w}-3`],
  }],
});

const goals = (w: string, t = w) => ({ new_tasks: [{ title: `Add a ${t}`, description: `Build the ${t}.`, goal: `goal-${w}` }] });

const ALL = [[pm, PM_SCHEMA], [split, SPLIT_SCHEMA], [read, READ_SCHEMA], [lead, LEAD_SCHEMA], [goals, GOALS_SCHEMA]] as const;

/** The server, with one task waiting to be sorted. */
function triaged(t: TestContext, answer: unknown) {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("UPDATE tasks SET stage='triage'").run();
  const result = applyTriage(makeCtx(s.db, clock()), 'N-1', answer);
  return { result, task: one<{ checks: string; files: string }>(s.db, 'SELECT checks, files FROM tasks') };
}

for (const key of ['test', 'exit']) {
  test(`with the key '${key}' commands, files and the install command arrive as given and the server reads them`, (t) => {
    for (const [answer, schema] of [[pm, PM_SCHEMA], [split, SPLIT_SCHEMA], [read, READ_SCHEMA]] as const) {
      const given = answer(key);
      const before = structuredClone(given);
      // The same answer with the key kept where it has to work and hidden in what a person reads.
      assert.deepEqual(hide(given, [key], schema), answer(key, '***'));
      assert.deepEqual(given, before, 'the given answer is left as it was');
    }

    const sorted = triaged(t, hide(pm(key), [key], PM_SCHEMA));
    assert.equal(sorted.result.ok, true);
    assert.deepEqual(JSON.parse(sorted.task.checks), pm(key).checks);
    assert.deepEqual(JSON.parse(sorted.task.files), pm(key).files);

    const parts = readSplit(hide(split(key), [key], SPLIT_SCHEMA));
    assert.ok(parts.ok);
    assert.deepEqual(parts.children.map((c) => [c.checks, c.files]), split(key).children.map((c) => [c.checks, c.files]));

    const found = readSetupSuggestions(hide(read(key), [key], READ_SCHEMA));
    assert.ok(found.ok);
    assert.deepEqual([found.checks, found.sensitive_areas, found.install], [read(key).checks, read(key).sensitive_areas, read(key).install]);
  });
}

test('a short key that is part of a task id or goal id leaves the ids as they are', () => {
  for (const key of ['WEBT', 'goal', 'made-up']) {
    assert.deepEqual(hide(lead(key), [key], LEAD_SCHEMA), lead(key, '***'), key);
    for (const [answer, schema] of [[pm, PM_SCHEMA], [goals, GOALS_SCHEMA]] as const) {
      assert.deepEqual(hide(answer(key), [key], schema), answer(key, '***'), key);
    }
  }
});

test('a key of 8 or more characters is hidden in commands, files and ids too', () => {
  for (const key of [LONG, 'contains']) {
    // 'contains:' is itself the key in one case, so every place it stands in is hidden.
    for (const [answer, schema] of ALL) assert.deepEqual(hide(answer(key), [key], schema), JSON.parse(JSON.stringify(answer(key)).replaceAll(key, '***')), key);
  }
});

test('with a short and a long key only the long one is hidden in commands, files and ids, and both in the text', () => {
  for (const [answer, schema] of ALL) {
    assert.deepEqual(hide(answer(`test-${LONG}`, `test ${LONG}`), ['test', LONG], schema), answer('test-***', '*** ***'));
  }
});

test('the same names where the schema does not declare them, and an answer without a schema, are hidden', () => {
  const given = { cmd: 'npm test', expect: 'test', install: 'test', files: ['test'], sensitive_areas: ['test'], id: 'test', deps: ['test'], goal: 'test' };
  const hidden = { cmd: 'npm ***', expect: '***', install: '***', files: ['***'], sensitive_areas: ['***'], id: '***', deps: ['***'], goal: '***' };
  assert.deepEqual(hide(given, ['test']), hidden);
  assert.deepEqual(hide(given, ['test'], { type: 'object', properties: {} }), hidden);
  // Declared at another place of the schema only.
  assert.deepEqual(hide(given, ['test'], LEAD_SCHEMA), hidden);
  assert.deepEqual(hide({ extra: given, checks: [{ files: ['test'] }] }, ['test'], PM_SCHEMA), { extra: hidden, checks: [{ files: ['***'] }] });
});

test('a value of another shape in one of these fields does not throw and is hidden with every key', () => {
  const given = {
    checks: [{ cmd: 7, expect: { said: 'test' } }, { cmd: ['npm test'], expect: null }],
    files: 'test/a.ts', goal: ['test'],
  };
  assert.deepEqual(hide(given, ['test'], PM_SCHEMA), {
    checks: [{ cmd: 7, expect: { said: '***' } }, { cmd: ['npm ***'], expect: null }],
    files: '***/a.ts', goal: ['***'],
  });
  assert.deepEqual(hide({ files: ['test', 7, null, { in: 'test' }] }, ['test'], PM_SCHEMA), { files: ['***', 7, null, { in: '***' }] });
  assert.deepEqual(hide({ files: { test: 'test' } }, ['test'], PM_SCHEMA), { files: { test: '***' } });
});

test("with a real server and runner and the key 'test' the task is stored with the check 'npm test'", async (t) => {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const net: typeof fetch = async (input, init) => {
    const reply = await fetch(input, init);
    if (!String(input).endsWith('/api/runner/claim') || reply.status !== 200) return reply;
    const claimed = await reply.json() as { job: object | null };
    return Response.json({ ...claimed, job: claimed.job && { ...claimed.job, connection: { api_key: 'test' } } });
  };
  const answer = { ...pm('test'), goal: '' };
  const adapter: ProviderAdapter = { ...fakeAdapter, async run(run) { return { ...await fakeAdapter.run(run), structured: answer }; } };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  s.db.prepare("UPDATE tasks SET stage='triage'").run();
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });

  assert.equal(await runner.runOnce(), true);
  const task = one<{ stage: string; checks: string; files: string; why: string }>(s.db, 'SELECT stage, checks, files, priority_reason_tech AS why FROM tasks');
  assert.equal(task.stage, 'ready');
  assert.deepEqual(JSON.parse(task.checks)[0], { cmd: 'npm test', expect: 'exit0' });
  assert.deepEqual(JSON.parse(task.files), answer.files);
  assert.match(task.why, /The \*\*\* run is first\./);
});
