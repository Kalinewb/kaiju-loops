// "Use these areas" when several areas cover the found files together (server/engine/found-areas.ts), and the function
// that says which paths no area holds (shared/risk.ts).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { unheldPaths } from '../shared/risk.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = s.app.engine;
  const machine = joinMachine(s.db);
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machine.machine_id);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine.machine_id);
  const made = await s.call('POST', '/api/projects', { name: 'recipes', repo_url: 'https://example.com/me/recipes.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  const read = async (sensitive_areas: string[]) => {
    assert.equal((await s.call('POST', `/api/projects/${id}/read`)).status, 200);
    const job = claimWork(ctx, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
    finishWork(ctx, machine.machine_id, job.id, { result: { outcome: 'ok', answer: {
      tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'This week.',
      checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas,
    } } });
  };
  const use = () => s.call('POST', `/api/projects/${id}/read/areas`);
  const add = async (name: string, globs: string[]) => {
    const r = await s.call('POST', `/api/projects/${id}/areas`, { name, globs });
    assert.ok(r.status < 300, JSON.stringify(r.json));
  };
  const areas = async () => (await s.call('GET', `/api/projects/${id}/areas`)).json.areas as { id: string; name: string; globs: string[] }[];
  const found = async () => (await areas()).find((a) => a.name === 'found in the code');
  const stored = () => JSON.stringify(['sensitive_areas', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`)));
  const lines = () => all(s.db, 'SELECT * FROM changes').length;
  const undo = (change: string) => s.call('POST', `/api/undo/${change}`);
  return { s, read, use, add, areas, found, stored, lines, undo };
}

test('two areas that cover the paths together leave nothing', () => {
  assert.deepEqual(unheldPaths([{ globs: ['server/auth.ts'] }, { globs: ['deploy/'] }], ['server/auth.ts', 'deploy/keys/**']), []);
});

test('the paths no area holds come back in their order', () => {
  assert.deepEqual(unheldPaths([{ globs: ['b.ts'] }], ['c.ts', 'b.ts', 'a.ts']), ['c.ts', 'a.ts']);
});

test('with no areas every path is left', () => {
  assert.deepEqual(unheldPaths([], ['b.ts', 'a.ts']), ['b.ts', 'a.ts']);
});

test('upper and lower case do not count', () => {
  assert.deepEqual(unheldPaths([{ globs: ['Server/Auth.ts'] }, { globs: ['DEPLOY/'] }], ['server/auth.ts', 'deploy/key']), []);
});

test('after a full area, a second area with the new file makes a press say it is there', async (t) => {
  const w = await world(t);
  const paths = Array.from({ length: 20 }, (_, i) => `part${i}/`);
  await w.read(paths);
  await w.use();
  await w.read(['part0/', 'other.ts']);
  assert.equal((await w.use()).json.note.code, 'found_areas_full');
  await w.add('more', ['other.ts']);
  const before = w.stored();
  const r = await w.use();
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { changeId: null, note: words('found_areas_there') });
  assert.equal(w.stored(), before);
});

test("a first press adds only the file a person's area does not hold", async (t) => {
  const w = await world(t);
  await w.add('payments', ['server/pay.ts']);
  await w.read(['server/pay.ts', 'server/auth.ts']);
  const r = await w.use();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual((await w.found())!.globs, ['server/auth.ts']);
  assert.equal((await w.areas()).length, 2);
});

test('an area with 19 paths takes the one file no other area holds', async (t) => {
  const w = await world(t);
  const paths = Array.from({ length: 19 }, (_, i) => `part${i}/`);
  await w.read(paths);
  await w.use();
  await w.add('payments', ['server/pay.ts']);
  await w.read(['server/pay.ts', 'server/auth.ts']);
  const r = await w.use();
  assert.deepEqual(r.json.note, words('found_areas_more'));
  assert.deepEqual((await w.found())!.globs, [...paths, 'server/auth.ts']);
});

test('a press that adds is one undo line, and Undo takes away only what it added', async (t) => {
  const w = await world(t);
  await w.add('payments', ['server/pay.ts']);
  await w.read(['server/pay.ts', 'server/auth.ts']);
  const kept = await w.areas();
  const before = w.lines();
  const one = await w.use();
  assert.equal(w.lines(), before + 1);
  assert.equal((await w.undo(one.json.changeId)).status, 200);
  assert.deepEqual(await w.areas(), kept);

  await w.use();
  await w.read(['server/pay.ts', 'server/auth.ts', 'deploy/']);
  const first = await w.areas();
  const lines = w.lines();
  const two = await w.use();
  assert.equal(w.lines(), lines + 1);
  assert.deepEqual((await w.found())!.globs, ['server/auth.ts', 'deploy/']);
  assert.equal((await w.undo(two.json.changeId)).status, 200);
  assert.deepEqual(await w.areas(), first);
});
