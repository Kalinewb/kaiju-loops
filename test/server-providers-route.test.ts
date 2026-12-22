// GET /api/providers: the AI providers, how each connects, whether a machine has it ready, who uses it. Reads only.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1','one'), ('m2','two')").run();
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('pr','K','Proj','m1',0)").run();
  const provider = (id: string, kind: string, name: string, baseUrl: string | null = null) =>
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, created_at) VALUES (?,?,?,?,0)').run(id, kind, name, baseUrl);
  const check = (machine: string, prov: string, ok: 0 | 1, at: number | null = 1, tech: string | null = null, plain: string | null = null) =>
    s.db.prepare('INSERT INTO machine_providers (machine_id, provider_id, ok, checked_at, note_tech, note_plain) VALUES (?,?,?,?,?,?)').run(machine, prov, ok, at, tech, plain);
  let n = 0;
  const person = (prov: string | null) =>
    s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES (?, 'pr', 'engineer', ?, ?)").run(`q${++n}`, `P${n}`, prov);
  const get = () => s.call('GET', '/api/providers');
  return { s, provider, check, person, get };
}

test('no providers: an empty list and no people', async (t) => {
  const { get } = await world(t);
  const r = await get();
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { providers: [], people: 0 });
});

test('one ok machine: connected, with the singular plain text', async (t) => {
  const { provider, check, get } = await world(t);
  provider('a', 'claude-code', 'Claude'); check('m1', 'a', 1);
  const [p] = (await get()).json.providers;
  assert.equal(p.connected, true);
  assert.equal(p.machines, 1);
  assert.equal(p.how, 'your Claude plan');
  assert.equal(p.status.plain, 'Connected on 1 machine.');
  assert.equal(p.status.code, 'provider_connected');
  assert.equal(p.note, null);
});

test('two ok machines say 2 machines', async (t) => {
  const { provider, check, get } = await world(t);
  provider('a', 'codex-cli', 'Codex'); check('m1', 'a', 1); check('m2', 'a', 1);
  const [p] = (await get()).json.providers;
  assert.equal(p.machines, 2);
  assert.equal(p.status.plain, 'Connected on 2 machines.');
  assert.equal(p.how, 'a program installed on a machine');
});

test('a failed check is not connected and carries the newest note', async (t) => {
  const { provider, check, get } = await world(t);
  provider('a', 'gemini-cli', 'Gemini'); check('m1', 'a', 0, 5, 'old tech', 'old plain'); check('m2', 'a', 0, 9, 'not found', 'The command is not installed.');
  const [p] = (await get()).json.providers;
  assert.equal(p.connected, false);
  assert.equal(p.machines, 0);
  assert.equal(p.status.plain, 'Not connected: no machine has it ready.');
  assert.deepEqual(p.note, { tech: 'not found', plain: 'The command is not installed.' });
  assert.equal(p.how, 'a program installed on a machine');
});

test('not connected and never checked: no note', async (t) => {
  const { provider, get } = await world(t);
  provider('a', 'opencode', 'OpenCode');
  const [p] = (await get()).json.providers;
  assert.equal(p.note, null);
  assert.equal(p.how, 'a program installed on a machine');
});

test('openai-compat shows its address without any key, or says an address you give', async (t) => {
  const { provider, get } = await world(t);
  provider('a', 'openai-compat', 'Local', 'https://user:sekret@llm.example.com:8080/v1?key=sekret');
  provider('b', 'openai-compat', 'Other');
  const ps = (await get()).json.providers;
  assert.equal(ps[0].how, 'https://llm.example.com:8080/v1');
  assert.equal(ps[1].how, 'an address you give');
  assert.ok(!JSON.stringify(ps).includes('sekret'));
});

test('usedBy counts only those who chose it; people counts everyone', async (t) => {
  const { provider, person, get } = await world(t);
  provider('a', 'claude-code', 'Claude'); provider('b', 'codex-cli', 'Codex');
  person('a'); person('a'); person('b'); person(null);
  const r = (await get()).json;
  assert.equal(r.people, 4);
  assert.deepEqual(r.providers.map((p: any) => [p.id, p.usedBy]), [['a', 2], ['b', 1]]);
});

test('order: connected first, then name, then id', async (t) => {
  const { provider, check, get } = await world(t);
  provider('d', 'claude-code', 'Zed'); check('m1', 'd', 1);
  provider('c', 'codex-cli', 'Beta');
  provider('b', 'codex-cli', 'Alpha');
  provider('a', 'codex-cli', 'Alpha');
  assert.deepEqual((await get()).json.providers.map((p: any) => p.id), ['d', 'a', 'b', 'c']);
});

test('without a token the call is refused, and a read token may make it', async (t) => {
  const { s } = await world(t);
  assert.equal((await s.raw('/api/providers')).status, 401);
  const token = await s.makeToken('read');
  const r = await s.withToken(token, 'GET', '/api/providers');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { providers: [], people: 0 });
});
