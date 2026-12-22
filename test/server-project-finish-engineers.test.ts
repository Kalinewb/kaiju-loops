// Finishing a project's setup lets as many engineers work as its new team has.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { setup } from './helpers/server.ts';

const REPO = 'https://github.com/example/notch.git';

async function started(t: { after: (f: () => void) => void }, preset?: string) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: REPO });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  if (preset) s.db.prepare('UPDATE loops SET preset_id=? WHERE project_id=?').run(preset, id);
  const finish = async () => {
    const done = await s.call('POST', `/api/projects/${id}/finish`);
    assert.equal(done.status, 200);
    return done;
  };
  const max = () => (s.db.prepare('SELECT engineers_max AS n FROM loops WHERE project_id=?').get(id) as { n: number }).n;
  const choose = async (n: number) => assert.equal((await s.call('PATCH', `/api/loops/${id}/settings`, { engineers_max: n })).status, 200);
  return { s, id, finish, max, choose };
}

test('finishing with no team chosen lets the three engineers of Product team work, and the loop list says so', async (t) => {
  const p = await started(t);
  await p.finish();
  assert.equal(p.max(), 3);
  const list = await p.s.call('GET', '/api/loops');
  assert.equal(list.status, 200);
  assert.equal((list.json.loops as { project_id: string; engineers_max: number }[]).find((l) => l.project_id === p.id)!.engineers_max, 3);
});

for (const [preset, engineers] of [['release-push', 6], ['prototype-crew', 2]] as const) {
  test(`finishing with ${preset} gives ${engineers} engineers at most`, async (t) => {
    const p = await started(t, preset);
    await p.finish();
    assert.equal(p.max(), engineers);
  });
}

test('a number the owner chose before finishing is kept', async (t) => {
  const p = await started(t);
  await p.choose(4);
  await p.finish();
  assert.equal(p.max(), 4);
});

test('a team without engineers leaves the number as it is', async (t) => {
  const p = await started(t, 'audit-only');
  await p.finish();
  assert.equal(p.max(), 2);
});

test('a project with a person added by hand keeps its number', async (t) => {
  const p = await started(t);
  const added = await p.s.call('POST', `/api/projects/${p.id}/people`, { template: 'engineer', name: 'Engineer', job_line: 'Build tasks.' });
  assert.equal(added.status, 201);
  await p.finish();
  assert.equal(p.max(), 2);
});

test('Undo of Finish leaves the number, and finishing again keeps the one chosen since', async (t) => {
  const p = await started(t);
  const done = await p.finish();
  assert.equal((await p.s.call('POST', `/api/undo/${done.headers.get('x-change-id')}`)).status, 200);
  assert.equal(p.max(), 3);
  await p.choose(5);
  await p.finish();
  assert.equal(p.max(), 5);
});
