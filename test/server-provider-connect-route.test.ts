// POST /api/providers/connect: the owner adds an OpenAI-compatible address, with Undo. An address that could carry a key
// is refused, so no key reaches the database through it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers/server.ts';
import { PROVIDER_CONNECT_REFUSAL_CODES, words } from '../shared/words.ts';

const PATH = '/api/providers/connect';
const ADDRESS = 'http://127.0.0.1:11434/v1';
const LOCAL = { name: 'Local model', base_url: ADDRESS };

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const listed = async () => (await s.call('GET', '/api/providers')).json.providers;
  const count = (table: 'providers' | 'changes') => (s.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  const add = (body: unknown = LOCAL) => s.call('POST', PATH, body);
  return { s, listed, count, add };
}

function refused(r: { status: number; json: any }, status: number, code: (typeof PROVIDER_CONNECT_REFUSAL_CODES)[number]) {
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.equal(r.json.error, words(code).plain);
  assert.equal(r.json.tech, words(code).tech);
}

test('the owner adds an address, and the list shows it as not connected yet', async (t) => {
  const { s, listed, add } = await world(t);
  const r = await add({ name: '  Local model  ', base_url: `  ${ADDRESS}  ` });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.deepEqual(r.json.note, words('provider_added', { name: 'Local model' }));
  assert.equal(r.json.note.plain, 'Added Local model. Save its key to connect it.');
  assert.equal(r.json.note.tech, 'openai-compat provider Local model added; no key is saved for it');
  const [p, ...rest] = await listed();
  assert.equal(rest.length, 0);
  assert.equal(p.id, r.json.id);
  assert.equal(p.name, 'Local model');
  assert.equal(p.kind, 'openai-compat');
  assert.equal(p.how, ADDRESS);
  assert.equal(p.connected, false);
  const row = s.db.prepare('SELECT base_url, models FROM providers WHERE id=?').get(r.json.id) as { base_url: string; models: string };
  assert.deepEqual({ ...row }, { base_url: ADDRESS, models: '[]' });
});

test('the open screens are told when a provider is added and when that is undone', async (t) => {
  const { s, add } = await world(t);
  const seen: unknown[] = [];
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = (m) => { seen.push(m); return publish(m); };
  const r = await add();
  assert.deepEqual(seen, [{ topic: 'loops' }]);
  await s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.deepEqual(seen, [{ topic: 'loops' }, { topic: 'loops' }]);
});

test('Undo removes it, and undoing the Undo puts it back', async (t) => {
  const { s, listed, add } = await world(t);
  const r = await add();
  const undone = await s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(await listed(), []);
  const again = await s.call('POST', `/api/undo/${undone.json.changeId}`);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.deepEqual((await listed()).map((p: any) => [p.id, p.name, p.how]), [[r.json.id, 'Local model', ADDRESS]]);
});

test('it is not put back when the same address has been added again since', async (t) => {
  const { s, listed, add } = await world(t);
  const first = await add();
  const undone = await s.call('POST', `/api/undo/${first.json.changeId}`);
  const second = await add({ name: 'Newer', base_url: ADDRESS });
  assert.equal(second.status, 201);
  const r = await s.call('POST', `/api/undo/${undone.json.changeId}`);
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'restore_newer_work');
  assert.deepEqual((await listed()).map((p: any) => p.id), [second.json.id]);
});

test('once a person uses it, its Undo is refused and it stays', async (t) => {
  const { s, listed, count, add } = await world(t);
  const r = await add();
  s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1','one')").run();
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('pr','K','Proj','m1',0)").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('q1','pr','engineer','Ada',?)").run(r.json.id);
  const lines = count('changes');
  const undone = await s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.equal(undone.status, 409, JSON.stringify(undone.json));
  assert.equal(undone.json.code, 'restore_newer_work');
  assert.equal((await listed()).length, 1);
  assert.equal(count('changes'), lines);
});

test('a name is needed, of at most 60 characters on one line', async (t) => {
  const { count, add } = await world(t);
  for (const name of [undefined, 7, '', '   ', 'a'.repeat(61), 'two\nlines']) {
    refused(await add({ name, base_url: ADDRESS }), 400, 'provider_connect_no_name');
  }
  assert.equal(count('providers'), 0);
  assert.equal(count('changes'), 0);
  assert.equal((await add({ name: 'a'.repeat(60), base_url: ADDRESS })).status, 201);
});

test('an address that is not a web address, or could carry a key, is refused', async (t) => {
  const { count, add } = await world(t);
  const bad = [
    undefined, 7, '', '   ', 'not a url', 'ftp://h', 'h/v1', 'https://u:p@h/v1', 'https://u@h/v1', 'https://:p@h/v1',
    'https://h/v1?key=abc123', 'https://h/v1?', 'https://h/v1#k', 'https://h/v1#', 'https://h/v1 abc123', 'https://h/v\t1',
    `https://h/${'a'.repeat(491)}`,
  ];
  for (const base_url of bad) refused(await add({ name: 'Acme', base_url }), 400, 'provider_connect_bad_address');
  assert.equal(count('providers'), 0);
  assert.equal(count('changes'), 0);
  assert.equal((await add({ name: 'Acme', base_url: `https://h/${'a'.repeat(490)}` })).status, 201);
});

test('a key written into a refused address never reaches the database files', async (t) => {
  const { s, add } = await world(t);
  refused(await add({ name: 'Acme', base_url: 'https://h/v1?key=abc123' }), 400, 'provider_connect_bad_address');
  const files = readdirSync(s.dir).filter((f) => f.includes('.db')).map((f) => join(s.dir, f));
  assert.ok(files.length >= 1 && files.every((f) => existsSync(f)), 'the database file was not found');
  for (const f of files) assert.equal(readFileSync(f).includes('abc123'), false, f);
});

test('the same address is added once', async (t) => {
  const { count, add } = await world(t);
  assert.equal((await add()).status, 201);
  refused(await add({ name: 'Another name', base_url: ` ${ADDRESS} ` }), 409, 'provider_connect_same_address');
  assert.equal(count('providers'), 1);
  assert.equal(count('changes'), 1);
});

test('only the owner or a full token may add an address', async (t) => {
  const { s, count } = await world(t);
  for (const scope of ['operate', 'read']) {
    const r = await s.withToken(await s.makeToken(scope), 'POST', PATH, LOCAL);
    assert.equal(r.status, 403, scope);
    assert.equal(r.json.needs_scope, 'full', scope);
  }
  assert.equal(count('providers'), 0);
  assert.equal((await s.withToken(await s.makeToken('full'), 'POST', PATH, LOCAL)).status, 201);
});
