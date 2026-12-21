// Finishing a project's setup gives it the three default sensitive areas, once; Undo of the start does not count them as work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { validateChange } from '../shared/setup-schema.ts';
import { DEFAULT_AREAS } from '../server/engine/areas-default.ts';
import { setup } from './helpers/server.ts';

async function started(t: { after: (f: () => void) => void }) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  const startChange = made.headers.get('x-change-id')!;
  const areas = async () => (await s.call('GET', `/api/projects/${id}/areas`)).json.areas as any[];
  const finish = () => s.call('POST', `/api/projects/${id}/finish`);
  const rows = () => (s.db.prepare('SELECT 1 FROM sensitive_areas WHERE project_id=?').all(id) as unknown[]).length;
  return { s, id, startChange, areas, finish, rows };
}

test('the default areas are valid, in order, with relative paths', () => {
  assert.deepEqual(DEFAULT_AREAS.map((a) => a.name), ['login and tokens', 'database changes', 'deploy scripts']);
  for (const a of DEFAULT_AREAS) assert.equal(validateChange('project', { owner_only_paths: [...a.globs] }).ok, true);
});

test('finishing gives the three areas in order', async (t) => {
  const p = await started(t);
  assert.equal((await p.areas()).length, 0);
  assert.equal((await p.finish()).status, 200);
  const rows = await p.areas();
  assert.deepEqual(rows.map((a) => a.name), ['login and tokens', 'database changes', 'deploy scripts']);
  assert.deepEqual(rows.map((a) => a.globs), DEFAULT_AREAS.map((a) => [...a.globs]));
});

test('a second finish and a finish after Undo of Finish add none', async (t) => {
  const p = await started(t);
  const first = await p.finish();
  await p.finish();
  assert.equal(p.rows(), 3);
  const undone = await p.s.call('POST', `/api/undo/${first.headers.get('x-change-id')}`);
  assert.equal(undone.status, 200);
  assert.equal(p.rows(), 3);
  assert.equal((await p.finish()).status, 200);
  assert.equal(p.rows(), 3);
});

test('a project that already has an area by hand gets none added', async (t) => {
  const p = await started(t);
  const added = await p.s.call('POST', `/api/projects/${p.id}/areas`, { name: 'payments', globs: ['pay/**'] });
  assert.equal(added.status, 201);
  await p.finish();
  const rows = await p.areas();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'payments');
});

test('Undo of the start after finish and Undo of finish leaves no area', async (t) => {
  const p = await started(t);
  const fin = await p.finish();
  assert.equal((await p.s.call('POST', `/api/undo/${fin.headers.get('x-change-id')}`)).status, 200);
  const undone = await p.s.call('POST', `/api/undo/${p.startChange}`);
  assert.equal(undone.status, 200);
  assert.equal(p.rows(), 0);
});

test('after the owner removes one default area, Undo of the start refuses and keeps the rest', async (t) => {
  const p = await started(t);
  const fin = await p.finish();
  assert.equal((await p.s.call('POST', `/api/undo/${fin.headers.get('x-change-id')}`)).status, 200);
  const [first] = await p.areas();
  assert.equal((await p.s.call('DELETE', `/api/areas/${first.id}`)).status, 200);
  const undone = await p.s.call('POST', `/api/undo/${p.startChange}`);
  assert.equal(undone.status, 409);
  assert.equal(undone.json.code, 'project_has_work');
  assert.equal(p.rows(), 2);
});
