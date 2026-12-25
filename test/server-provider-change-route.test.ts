// PATCH and DELETE /api/providers/:id: the owner corrects or removes a provider that was added by its address, with
// Undo. The saved key is kept by a correction, removed with the provider, and never shown.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers/server.ts';
import { providerKey, saveProviderKey, SECRETS_FILE } from '../server/engine/keys.ts';
import { PROVIDER_CHANGE_REFUSAL_CODES, words } from '../shared/words.ts';

const ADDRESS = 'http://127.0.0.1:11434/v1';
const OTHER = 'https://two.example/v1';
const KEY = 'sk-test-not-a-real-key-change';
const MODELS = [{ id: 'one', tier: 'small', label: 'one' }];

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const logged: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) t.mock.method(console, level, (...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
  await s.login();
  const seen: unknown[] = [];
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = (m) => { seen.push(m); return publish(m); };
  const added = await s.call('POST', '/api/providers/connect', { name: 'Acme', base_url: ADDRESS });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const id = added.json.id as string;
  const path = `/api/providers/${id}`;
  seen.length = 0;
  const answers: unknown[] = [];
  const send = async (method: string, at: string, body?: unknown) => {
    const r = await s.call(method, at, body);
    answers.push(r.json);
    return r;
  };
  const patch = (body: unknown, at = path) => send('PATCH', at, body);
  const remove = (at = path) => send('DELETE', at);
  const undo = (changeId: string) => send('POST', `/api/undo/${changeId}`);
  const row = (of = id) => {
    const r = s.db.prepare('SELECT name, base_url, models FROM providers WHERE id=?').get(of) as { name: string; base_url: string; models: string } | undefined;
    return r ? { ...r } : null;
  };
  const lines = () => s.db.prepare('SELECT table_name, row_id, before, after FROM changes ORDER BY rowid').all().map((r) => ({ ...r })) as { table_name: string; row_id: string; before: string | null; after: string | null }[];
  /** No answer, undo line or console line holds a key. */
  const noKeyShown = () => assert.equal(JSON.stringify([answers, lines(), logged]).includes('sk-test'), false);
  return { s, id, path, seen, patch, remove, undo, row, lines, noKeyShown };
}

type World = Awaited<ReturnType<typeof world>>;

function refused(r: { status: number; json: any }, status: number, code: string, params: Record<string, string | number> = {}) {
  assert.equal(r.status, status, JSON.stringify(r.json));
  const w = words(code, params);
  assert.equal(r.json.code, code);
  assert.equal(r.json.error, w.plain);
  assert.equal(r.json.tech, w.tech);
}

/** Runs one request that has to be refused and checks that no row, undo line, key or screen changed. */
async function changesNothing(w: World, request: () => Promise<{ status: number; json: any }>, status: number, code: string, params: Record<string, string | number> = {}) {
  const before = [w.row(), w.lines(), providerKey(w.s.dir, w.id), w.seen.length];
  refused(await request(), status, code, params);
  assert.deepEqual([w.row(), w.lines(), providerKey(w.s.dir, w.id), w.seen.length], before);
}

function addPerson(w: World, personId = 'q1') {
  w.s.db.prepare("INSERT OR IGNORE INTO machines (id, name) VALUES ('m1','one')").run();
  w.s.db.prepare("INSERT OR IGNORE INTO projects (id, key, name, machine_id, created_at) VALUES ('pr','K','Proj','m1',0)").run();
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES (?,'pr','engineer','Ada',?)").run(personId, w.id);
}

function addJob(w: World, state: string) {
  w.s.db.prepare("INSERT OR IGNORE INTO projects (id, key, name, created_at) VALUES ('pr','K','Proj',0)").run();
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at) VALUES (?,'role','pr',?,?,0)")
    .run(`job-${state}`, JSON.stringify({ provider_id: w.id }), state);
}

const CHANGES = [
  { what: 'name', body: { name: '  Bolt  ' }, name: 'Bolt', base_url: ADDRESS, addressChanged: false },
  { what: 'address', body: { base_url: `  ${OTHER}  ` }, name: 'Acme', base_url: OTHER, addressChanged: true },
  { what: 'name and address', body: { name: 'Bolt', base_url: OTHER }, name: 'Bolt', base_url: OTHER, addressChanged: true },
];

for (const c of CHANGES) {
  test(`a changed ${c.what} is saved with one Undo, which can be undone again`, async (t) => {
    const w = await world(t);
    const r = await w.patch(c.body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json, { changeId: r.json.changeId, note: words('provider_changed', { name: c.name, addressChanged: c.addressChanged, hasKey: false }) });
    assert.equal(r.json.note.plain, `Changed ${c.name}.`);
    assert.equal(r.headers.get('x-change-id'), r.json.changeId);
    assert.deepEqual(w.row(), { name: c.name, base_url: c.base_url, models: '[]' });
    assert.equal(w.lines().length, 2);
    const line = w.lines()[1];
    assert.deepEqual([line.table_name, line.row_id], ['provider_details', w.id]);
    assert.deepEqual(JSON.parse(line.before!), { name: 'Acme', base_url: ADDRESS });
    assert.deepEqual(JSON.parse(line.after!), { name: c.name, base_url: c.base_url });
    assert.deepEqual(w.seen, [{ topic: 'loops' }]);

    const models = await w.s.call('PUT', `${w.path}/models`, { models: MODELS });
    assert.equal(models.status, 200, JSON.stringify(models.json));
    const undone = await w.undo(r.json.changeId);
    assert.equal(undone.status, 200, JSON.stringify(undone.json));
    assert.deepEqual(w.row(), { name: 'Acme', base_url: ADDRESS, models: JSON.stringify(MODELS) });
    const again = await w.undo(undone.json.changeId);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.deepEqual(w.row(), { name: c.name, base_url: c.base_url, models: JSON.stringify(MODELS) });
    w.noKeyShown();
  });
}

test('the note speaks of the key only when the address changed and one is saved, and the key is kept', async (t) => {
  const w = await world(t);
  saveProviderKey(w.s.dir, w.id, KEY);
  const renamed = await w.patch({ name: 'Bolt' });
  assert.equal(renamed.json.note.plain, 'Changed Bolt.');
  const moved = await w.patch({ base_url: OTHER });
  assert.equal(moved.json.note.plain, 'Changed Bolt. Its saved key is sent to the new address from now on.');
  assert.deepEqual(moved.json.note, words('provider_changed', { name: 'Bolt', addressChanged: true, hasKey: true }));
  assert.equal(providerKey(w.s.dir, w.id), KEY);
  w.noKeyShown();
});

test('the same values are no change: no undo line and nothing told to the screens', async (t) => {
  const w = await world(t);
  for (const body of [{ name: 'Acme' }, { base_url: ADDRESS }, { name: ' Acme ', base_url: ` ${ADDRESS} ` }]) {
    const r = await w.patch(body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json, { changeId: null, note: words('provider_change_same') });
    assert.equal(r.headers.get('x-change-id'), null);
  }
  assert.equal(w.lines().length, 1);
  assert.deepEqual(w.seen, []);
});

test('a bad name, a bad address, an empty body and a taken address are refused and change nothing', async (t) => {
  const w = await world(t);
  assert.equal((await w.s.call('POST', '/api/providers/connect', { name: 'Taken', base_url: OTHER })).status, 201);
  w.seen.length = 0;
  for (const name of [null, 7, '', '   ', 'a'.repeat(61), 'two\nlines']) {
    await changesNothing(w, () => w.patch({ name, base_url: 'https://three.example/v1' }), 400, 'provider_change_no_name');
  }
  for (const base_url of [null, 7, '', 'not a url', 'ftp://h', 'https://u:p@h/v1', 'https://h/v1?key=sk-test-in-address', 'https://h/v1#k', `https://h/${'a'.repeat(491)}`]) {
    await changesNothing(w, () => w.patch({ name: 'Bolt', base_url }), 400, 'provider_change_bad_address');
  }
  await changesNothing(w, () => w.patch({}), 400, 'provider_change_nothing');
  await changesNothing(w, () => w.patch({ models: [] }), 400, 'provider_change_nothing');
  await changesNothing(w, () => w.patch({ name: 'Bolt', base_url: ` ${OTHER} ` }), 409, 'provider_connect_same_address');
  w.noKeyShown();
});

test('another kind and an unknown id are refused, and every refusal has both wordings', async (t) => {
  const w = await world(t);
  w.s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Claude',0)").run();
  for (const request of [() => w.patch({ name: 'Bolt' }, '/api/providers/cli1'), () => w.remove('/api/providers/cli1')]) {
    await changesNothing(w, request, 409, 'provider_change_not_here');
  }
  assert.equal(w.row('cli1')!.name, 'Claude');
  for (const request of [() => w.patch({ name: 'Bolt' }, '/api/providers/nobody'), () => w.remove('/api/providers/nobody')]) {
    await changesNothing(w, request, 404, 'provider_key_no_provider');
  }
  for (const code of PROVIDER_CHANGE_REFUSAL_CODES) {
    const { tech, plain } = words(code);
    assert.ok(tech && plain && tech !== code, code);
    assert.match(plain, /nothing was changed\.$|not be changed or removed here\.$|not removed\.|stays in the list\./, code);
  }
});

test('the Undo of a correction is refused once another provider has taken the address', async (t) => {
  const w = await world(t);
  const r = await w.patch({ base_url: OTHER });
  assert.equal((await w.s.call('POST', '/api/providers/connect', { name: 'Newer', base_url: ADDRESS })).status, 201);
  await changesNothing(w, () => w.undo(r.json.changeId), 409, 'restore_newer_work');
});

test('the Undo of a correction is refused once the provider is gone', async (t) => {
  const w = await world(t);
  const changed = await w.patch({ name: 'Bolt' });
  assert.equal((await w.remove()).status, 200);
  const undone = await w.undo(changed.json.changeId);
  assert.equal(undone.status, 409, JSON.stringify(undone.json));
  assert.equal(undone.json.code, 'undo_changed_since');
  assert.equal(w.row(), null);
});

test('removing takes the row and its key, and Undo brings back name, address and models without the key', async (t) => {
  const w = await world(t);
  assert.equal((await w.s.call('PUT', `${w.path}/models`, { models: MODELS })).status, 200);
  saveProviderKey(w.s.dir, w.id, KEY);
  saveProviderKey(w.s.dir, 'another', 'sk-test-not-a-real-key-other');
  w.seen.length = 0;
  const before = w.row();
  const r = await w.remove();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json, { changeId: r.json.changeId, note: words('provider_removed', { name: 'Acme', keyRemoved: true }) });
  assert.equal(r.json.note.plain, 'Removed Acme. Its key was removed too: after an Undo, save the key again.');
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.equal(w.row(), null);
  assert.equal(providerKey(w.s.dir, w.id), undefined);
  assert.equal(providerKey(w.s.dir, 'another'), 'sk-test-not-a-real-key-other');
  const line = w.lines().at(-1)!;
  assert.deepEqual([line.table_name, line.row_id, line.after], ['providers', w.id, null]);
  assert.deepEqual(w.seen, [{ topic: 'loops' }]);

  const undone = await w.undo(r.json.changeId);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(w.row(), before);
  assert.equal(providerKey(w.s.dir, w.id), undefined);
  const again = await w.undo(undone.json.changeId);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(w.row(), null);
  w.noKeyShown();
});

test('removing a provider with no saved key says nothing about a key', async (t) => {
  const w = await world(t);
  const r = await w.remove();
  assert.equal(r.json.note.plain, 'Removed Acme.');
  assert.equal(existsSync(join(w.s.dir, SECRETS_FILE)), false);
});

test('it is not removed while a person uses it', async (t) => {
  const w = await world(t);
  saveProviderKey(w.s.dir, w.id, KEY);
  addPerson(w);
  await changesNothing(w, () => w.remove(), 409, 'provider_in_use', { name: 'Acme', count: 1 });
  addPerson(w, 'q2');
  const r = await w.remove();
  assert.equal(r.json.error, 'Acme is used by 2 people, so it was not removed. Give them another AI provider on the project\'s Team page first.');
  assert.equal(providerKey(w.s.dir, w.id), KEY);
  w.noKeyShown();
});

for (const state of ['queued', 'leased']) {
  test(`it is not removed while a ${state} job names it`, async (t) => {
    const w = await world(t);
    saveProviderKey(w.s.dir, w.id, KEY);
    addJob(w, state);
    await changesNothing(w, () => w.remove(), 409, 'provider_in_use', { name: 'Acme', count: 0 });
    assert.equal(words('provider_in_use', { name: 'Acme', count: 0 }).plain, 'Acme is being used right now, so it was not removed. Try again when that work is done.');
    w.s.db.prepare("UPDATE jobs SET state='done'").run();
    assert.equal((await w.remove()).status, 200);
  });
}

for (const table of ['model_runs', 'attempts']) {
  test(`it is not removed once work is recorded for it in ${table}`, async (t) => {
    const w = await world(t);
    saveProviderKey(w.s.dir, w.id, KEY);
    if (table === 'model_runs') {
      w.s.db.prepare("INSERT INTO model_runs (id, role, provider_id, started_at) VALUES ('r1','engineer',?,0)").run(w.id);
    } else {
      w.s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('pr','K','Proj',0)").run();
      w.s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES ('t1','pr',1,'One',0,0,0)").run();
      w.s.db.prepare("INSERT INTO attempts (id, task_id, n, provider_id, started_at) VALUES ('a1','t1',1,?,0)").run(w.id);
    }
    await changesNothing(w, () => w.remove(), 409, 'provider_has_history', { name: 'Acme' });
    assert.equal(providerKey(w.s.dir, w.id), KEY);
    w.noKeyShown();
  });
}

test('with a damaged key file nothing is removed', async (t) => {
  const w = await world(t);
  const file = join(w.s.dir, SECRETS_FILE);
  writeFileSync(file, `{"providers": ${KEY}`);
  await changesNothing(w, () => w.remove(), 503, 'provider_keys_damaged');
  assert.equal(readFileSync(file, 'utf8'), `{"providers": ${KEY}`);
  w.noKeyShown();
});

test('an operate token may neither change nor remove, nor undo either; a full token may', async (t) => {
  const w = await world(t);
  const operate = await w.s.makeToken('operate');
  const full = await w.s.makeToken('full');
  const lowRefused = async (method: string, path: string, body?: unknown) => {
    const before = [w.row(), w.lines()];
    const r = await w.s.withToken(operate, method, path, body);
    assert.equal(r.status, 403, `${method} ${path}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.needs_scope, 'full');
    assert.deepEqual([w.row(), w.lines()], before);
  };
  const allowed = async (method: string, path: string, body?: unknown) => {
    const r = await w.s.withToken(full, method, path, body);
    assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(r.json)}`);
    return r.json.changeId as string;
  };
  await lowRefused('PATCH', w.path, { name: 'Bolt' });
  await lowRefused('DELETE', w.path);
  const changed = await allowed('PATCH', w.path, { name: 'Bolt' });
  await lowRefused('POST', `/api/undo/${changed}`);
  await allowed('POST', `/api/undo/${changed}`);
  const removed = await allowed('DELETE', w.path);
  await lowRefused('POST', `/api/undo/${removed}`);
  await allowed('POST', `/api/undo/${removed}`);
  assert.equal(w.row()!.name, 'Acme');
});
