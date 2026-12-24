// "Use these areas" on Add a project (server/engine/found-areas.ts): the sensitive files the reading found become an area,
// the usual areas come with them, and everything added is taken back or put back by one Undo.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { DEFAULT_AREAS } from '../server/engine/areas-default.ts';
import { finishWork } from '../server/engine/report.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { sensitiveHits } from '../shared/risk.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const PATHS = ['server/auth.ts', 'deploy/keys/**'];
/** The found paths as they were found: a folder among them covers what lies inside it (shared/risk.ts). */
const GLOBS = [...PATHS];
const USUAL = DEFAULT_AREAS.map((a) => a.name);
const ALL = [...USUAL, 'found in the code'];

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = s.app.engine;
  const machine = joinMachine(s.db);
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machine.machine_id);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine.machine_id);
  const made = await s.call('POST', '/api/projects', { name: 'Recipes', repo_url: 'https://example.com/me/recipes.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  const read = async (sensitive_areas: string[] = PATHS) => {
    assert.equal((await s.call('POST', `/api/projects/${id}/read`)).status, 200);
    const job = claimWork(ctx, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
    finishWork(ctx, machine.machine_id, job.id, { result: { outcome: 'ok', answer: {
      tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'This week.',
      checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas,
    } } });
  };
  const use = (body?: unknown) => s.call('POST', `/api/projects/${id}/read/areas`, body);
  const areas = async () => (await s.call('GET', `/api/projects/${id}/areas`)).json.areas as { id: string; name: string; globs: string[] }[];
  const names = async () => (await areas()).map((a) => a.name);
  const finish = async () => assert.equal((await s.call('POST', `/api/projects/${id}/finish`)).status, 200);
  const undo = (change: string) => s.call('POST', `/api/undo/${change}`);
  const stored = () => JSON.stringify(['sensitive_areas', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`)));
  return { s, id, machine, read, use, areas, names, finish, undo, stored };
}

function assertRefused(r: Reply, status: number, code: string, params = {}) {
  const w = words(code, params);
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.deepEqual([r.json.code, r.json.tech, r.json.error], [code, w.tech, w.plain]);
  assert.notEqual(w.tech, w.plain);
}

test('one press gives the usual areas and the found paths, as one undo line, and Finish adds no more', async (t) => {
  const w = await world(t);
  await w.read();
  const lines = () => all(w.s.db, "SELECT * FROM changes WHERE table_name IN ('found_areas','sensitive_areas')").length;
  const r = await w.use();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.changeId, r.headers.get('x-change-id'));
  assert.deepEqual(r.json.note, words('found_areas_added', { count: 4 }));
  assert.equal(r.json.note.plain, 'Added. These files now get extra care. The usual areas were added as well.');
  assert.deepEqual(await w.names(), ALL);
  assert.deepEqual((await w.areas())[3]!.globs, GLOBS);
  assert.equal(lines(), 1);
  await w.finish();
  assert.deepEqual(await w.names(), ALL);
});

const hitBy = async (w: Awaited<ReturnType<typeof world>>, file: string) =>
  sensitiveHits([file], (await w.areas()).filter((a) => a.name === 'found in the code')).length === 1;

test('a found folder gives extra care to the files inside it, with or without a closing slash', async (t) => {
  const w = await world(t);
  await w.read(['server/db', 'migrations/', 'server/auth.ts']);
  await w.use();
  for (const file of ['server/db/schema.ts', 'migrations/001.sql', 'server/auth.ts']) assert.ok(await hitBy(w, file), file);
  assert.ok(!await hitBy(w, 'server/other.ts'));
  assert.equal((await w.use()).json.note.code, 'found_areas_there');
});

test('twenty found paths stay within what one area may hold, still cover folders and count as there', async (t) => {
  const w = await world(t);
  const paths = Array.from({ length: 20 }, (_, i) => `part${i}/`);
  await w.read(paths);
  await w.use();
  const area = (await w.areas())[3]!;
  assert.equal(area.globs.length, 20);
  for (const file of ['part0/a.ts', 'part19/deep/b.ts']) assert.ok(await hitBy(w, file), file);
  assert.equal((await w.s.call('PATCH', `/api/areas/${area.id}`, { globs: area.globs })).status, 200);
  assert.equal((await w.use()).json.note.code, 'found_areas_there');
});

test('Undo removes all four and Finish then gives the usual three', async (t) => {
  const w = await world(t);
  await w.read();
  const r = await w.use();
  assert.equal((await w.undo(r.json.changeId)).status, 200);
  assert.deepEqual(await w.names(), []);
  await w.finish();
  assert.deepEqual(await w.names(), USUAL);
});

test('Undo of the Undo brings the four back with the same ids', async (t) => {
  const w = await world(t);
  await w.read();
  const r = await w.use();
  const added = await w.areas();
  const undone = await w.undo(r.json.changeId);
  assert.equal(undone.status, 200);
  assert.equal((await w.undo(undone.headers.get('x-change-id') ?? undone.json.changeId)).status, 200);
  assert.deepEqual(await w.areas(), added);
});

test('a project that already has an area gets only the found one', async (t) => {
  const w = await world(t);
  await w.read();
  await w.s.call('POST', `/api/projects/${w.id}/areas`, { name: 'payments', globs: ['pay/**'] });
  const r = await w.use();
  assert.equal(r.json.note.plain, 'Added. These files now get extra care.');
  assert.deepEqual(await w.names(), ['payments', 'found in the code']);
});

test('a second press adds nothing and says so', async (t) => {
  const w = await world(t);
  await w.read();
  await w.use();
  const before = w.stored();
  const again = await w.use();
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { changeId: null, note: words('found_areas_there') });
  assert.equal(again.headers.get('x-change-id'), null);
  assert.equal(w.stored(), before);
});

test('an area of that name with other paths is left as it is and the answer says the name is there', async (t) => {
  const w = await world(t);
  await w.read();
  const mine = await w.s.call('POST', `/api/projects/${w.id}/areas`, { name: 'Found in the Code', globs: ['pay/**'] });
  const before = w.stored();
  const r = await w.use();
  assert.deepEqual(r.json, { changeId: null, note: words('area_same', { id: mine.json.id }) });
  assert.equal(w.stored(), before);
});

test('Undo is refused once one of the areas was removed, and changes nothing', async (t) => {
  const w = await world(t);
  await w.read();
  const r = await w.use();
  assert.equal((await w.s.call('DELETE', `/api/areas/${(await w.areas())[0]!.id}`)).status, 200);
  const before = w.stored();
  assertRefused(await w.undo(r.json.changeId), 409, 'undo_changed_since', { table: 'found_areas' });
  assert.equal(w.stored(), before);
});

test('the redo is refused when Finish gave the usual areas in between, and changes nothing', async (t) => {
  const w = await world(t);
  await w.read();
  const r = await w.use();
  const undone = await w.undo(r.json.changeId);
  await w.finish();
  const before = w.stored();
  assertRefused(await w.undo(undone.headers.get('x-change-id') ?? undone.json.changeId), 409, 'undo_changed_since', { table: 'found_areas' });
  assert.equal(w.stored(), before);
});

test('refusals have both wordings and change nothing, and paths in the request are ignored', async (t) => {
  const w = await world(t);
  const none = async () => {
    const before = w.stored();
    assertRefused(await w.use({ sensitive_areas: ['x/**'], paths: ['x/**'] }), 409, 'read_no_areas');
    assert.equal(w.stored(), before);
  };
  assertRefused(await w.s.call('POST', '/api/projects/nope/read/areas'), 404, 'refusal_project_gone');
  await none(); // no reading
  await w.read([]);
  await none(); // none found
  await w.read();
  w.s.db.prepare("UPDATE projects SET repo_url='https://example.com/me/other.git' WHERE id=?").run(w.id);
  await none(); // the reading is of an older address
  w.s.db.prepare("UPDATE projects SET repo_url='https://example.com/me/recipes.git' WHERE id=?").run(w.id);
  assert.equal((await w.use({ paths: ['x/**'] })).status, 200);
  assert.deepEqual((await w.areas())[3]!.globs, GLOBS);
});

test("a read token and a machine's token are refused", async (t) => {
  const w = await world(t);
  await w.read();
  const before = () => all(w.s.db, 'SELECT * FROM sensitive_areas').length;
  for (const token of [await w.s.makeToken('read'), w.machine.token]) {
    const r = await w.s.withToken(token, 'POST', `/api/projects/${w.id}/read/areas`);
    assert.equal(r.status, 403, JSON.stringify(r.json));
    assert.equal(before(), 0);
  }
});
