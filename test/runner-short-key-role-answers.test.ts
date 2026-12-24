// A local AI server takes any word as its key, also one that a role's answer is made of, such as 'high' or 'fix'. What
// the answer's schema fixes, its declared names and its words to choose from, arrives as it is; all else is hidden.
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
import { FINDINGS_SCHEMA } from '../server/engine/roles/findings.ts';
import { GOALS_SCHEMA } from '../server/engine/roles/goals.ts';
import { LEAD_SCHEMA } from '../server/engine/roles/lead.ts';
import { PM_KIND_SCHEMA, PM_SCHEMA } from '../server/engine/roles/pm.ts';
import { READ_SCHEMA } from '../server/engine/roles/setup.ts';
import { START_SCHEMA } from '../server/engine/roles/start.ts';
import type { JobResult } from '../shared/runner-api.ts';
import { one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

interface Schema { type?: string | string[]; properties?: Record<string, Schema>; items?: Schema; enum?: readonly unknown[] }

const hide = (answer: unknown, key: string, schema?: object): unknown =>
  (hideResult('role', { outcome: 'ok', answer } as JobResult, [key], schema) as { answer: unknown }).answer;

/** The words a schema gives to choose from, at any depth. */
function fixedWords(s: Schema): string[] {
  const inside = [...Object.values(s.properties ?? {}), ...(s.items ? [s.items] : [])];
  return [...(s.enum ?? []).filter((w): w is string => typeof w === 'string'), ...inside.flatMap(fixedWords)];
}

/** Commands, paths and ids: there a word shorter than 8 characters is not hidden. */
const COMMANDS_PATHS_IDS = ['cmd', 'expect', 'install', 'files', 'sensitive_areas', 'id', 'deps', 'goal'];

/**
 * A valid answer: `word` where it can be chosen, another word of the list elsewhere, and `text` in every free text, but
 * `kept` in the commands, paths and ids.
 */
function sample(s: Schema, word: string, text: string, kept = text): unknown {
  if (s.enum) return s.enum.includes(word) ? word : s.enum[0];
  if (s.properties) {
    return Object.fromEntries(Object.entries(s.properties).map(([name, x]) =>
      [name, sample(x, word, COMMANDS_PATHS_IDS.includes(name) ? kept : text, kept)]));
  }
  if (s.items) return [sample(s.items, word, text, kept), sample(s.items, word, text, kept)];
  return [s.type].flat().includes('boolean') ? true : text;
}

const WITH_WORDS: Record<string, Schema> = {
  'product manager': PM_SCHEMA, 'product manager with a kind': PM_KIND_SCHEMA, lead: LEAD_SCHEMA, 'look-around': FINDINGS_SCHEMA,
  'reading a project': READ_SCHEMA, 'first talk': START_SCHEMA,
};

for (const [role, schema] of Object.entries(WITH_WORDS)) {
  test(`${role}: a key that is one of the fixed words leaves them and the names, and is hidden in every free text`, () => {
    // Words shorter than 4 characters are never hidden, so they are no test of this.
    const words = fixedWords(schema).filter((w) => w.length >= 4);
    assert.ok(words.length, role);
    for (const word of words) {
      const given = sample(schema, word, `said ${word} here`);
      const before = structuredClone(given);
      const kept = word.length < 8 ? `said ${word} here` : 'said *** here';
      assert.deepEqual(hide(given, word, schema), sample(schema, word, 'said *** here', kept), word);
      assert.deepEqual(given, before, 'the given answer is left as it was');
    }
  });
}

test('a key equal to a declared name keeps the name, at the top and inside lists', () => {
  for (const [schema, key] of [
    [FINDINGS_SCHEMA, 'findings'], [FINDINGS_SCHEMA, 'description'], [PM_SCHEMA, 'priority'], [LEAD_SCHEMA, 'model_tier'],
    [GOALS_SCHEMA, 'new_tasks'], [START_SCHEMA, 'first_steps'],
  ] as const) {
    assert.deepEqual(hide(sample(schema, key, `said ${key}`), key, schema), sample(schema, key, 'said ***'), key);
  }
});

test('an undeclared name and a value outside the fixed words are hidden', () => {
  const key = 'made-up-key';
  assert.deepEqual(hide({ priority: `${key}!`, stage: key, [key]: key, extra: [{ [key]: `a ${key}` }] }, key, PM_SCHEMA),
    { priority: '***!', stage: '***', '***': '***', extra: [{ '***': 'a ***' }] });
  assert.deepEqual(hide({ updates: [{ priority: null, effort: 'very high', [key]: 1 }] }, 'high', LEAD_SCHEMA),
    { updates: [{ priority: null, effort: 'very ***', [key]: 1 }] });
  // A word of one place is no fixed word at another.
  assert.deepEqual(hide({ decision: 'high', risk: 'high' }, 'high', PM_SCHEMA), { decision: '***', risk: 'high' });
});

test('an answer of another shape, and a role without a schema, are hidden whole', () => {
  const key = 'findings';
  const given = { findings_found: [{ severity: key }] };
  const whole = { '***_found': [{ severity: '***' }] };
  assert.deepEqual(hide(given, key), whole);
  for (const schema of [{}, { type: 'array', items: FINDINGS_SCHEMA }, { properties: null }, { items: [] }]) {
    assert.deepEqual(hide(given, key, schema), whole, JSON.stringify(schema));
  }
  assert.deepEqual(hide([given], key, FINDINGS_SCHEMA), [whole]);
  assert.equal(hide(`said ${key}`, key, FINDINGS_SCHEMA), 'said ***');
  for (const answer of [null, 7, true]) assert.equal(hide(answer, key, FINDINGS_SCHEMA), answer);
  assert.deepEqual(hide({ findings_found: { [key]: key } }, key, FINDINGS_SCHEMA), { findings_found: { '***': '***' } });
  assert.deepEqual(hide({ findings_found: [key, null, [given]] }, key, FINDINGS_SCHEMA), { findings_found: ['***', null, [whole]] });
});

/** A server and a runner whose one job, the sorting of a new task, comes with `jobKey` and is answered with `answer`. */
async function sorting(t: TestContext, jobKey: string, answer: object) {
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
    return Response.json({ ...claimed, job: claimed.job && { ...claimed.job, connection: { api_key: jobKey } } });
  };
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
  return { runner, db: s.db };
}

test("with the key 'high' a product manager's answer with that priority is accepted and stored", async (t) => {
  const w = await sorting(t, 'high', {
    decision: 'now', size: 'S', risk: 'high', priority: 'high', priority_reason: 'This is of high value.',
    checks: [{ cmd: 'true', expect: 'exit0' }], files: ['built.txt'], goal: '',
  });
  assert.equal(await w.runner.runOnce(), true);
  const task = one<{ stage: string; priority: string; risk: string; why: string }>(w.db, 'SELECT stage, priority, risk, priority_reason_tech AS why FROM tasks');
  assert.deepEqual([task.stage, task.priority, task.risk], ['ready', 'high', 'high']);
  assert.match(task.why, /This is of \*\*\* value\./);
  assert.doesNotMatch(task.why, /high value/);
});
