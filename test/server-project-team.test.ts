// Finishing a project's setup gives its loop the people of its preset, once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PRESETS, PERSON_TEMPLATES } from '../shared/presets.ts';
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
  const startChange = made.headers.get('x-change-id')!;
  if (preset) s.db.prepare('UPDATE loops SET preset_id=? WHERE project_id=?').run(preset, id);
  const people = async () => (await s.call('GET', `/api/projects/${id}/people`)).json.people as any[];
  const finish = () => s.call('POST', `/api/projects/${id}/finish`);
  const presetOf = () => (s.db.prepare('SELECT preset_id FROM loops WHERE project_id=?').get(id) as { preset_id: string | null }).preset_id;
  return { s, id, startChange, people, finish, presetOf };
}

const expected = (presetId: string) => BUILTIN_PRESETS.find((p) => p.id === presetId)!.people;
const asTeam = (rows: any[]) => rows.map((p) => ({ template: p.template, count: p.count }));

test('finishing with no team chosen gives the people of Product team and stores its id', async (t) => {
  const p = await started(t);
  assert.equal(p.presetOf(), null);
  assert.equal((await p.people()).length, 0);
  assert.equal((await p.finish()).status, 200);
  const rows = await p.people();
  assert.deepEqual(asTeam(rows), expected('product-team'));
  assert.equal(p.presetOf(), 'product-team');
  rows.forEach((r, i) => {
    const tpl = PERSON_TEMPLATES[r.template];
    assert.equal(r.sort, i + 1);
    assert.equal(r.working, true);
    assert.equal(r.name, tpl.name);
    assert.equal(r.jobLine, tpl.job_line);
    assert.equal(r.may, tpl.may);
    assert.equal(r.runs, tpl.runs);
    assert.equal(r.modelTier, tpl.model_tier);
    assert.equal(r.effort, tpl.effort);
    assert.equal(r.spendShare, tpl.spend_share);
  });
});

test('a loop with another built-in team gets that team', async (t) => {
  const p = await started(t, 'maintenance-team');
  await p.finish();
  assert.deepEqual(asTeam(await p.people()), expected('maintenance-team'));
  assert.equal(p.presetOf(), 'maintenance-team');
});

test('a second finish and a finish after Undo add nobody', async (t) => {
  const p = await started(t);
  const first = await p.finish();
  const n = (await p.people()).length;
  assert.ok(n > 0);
  await p.finish();
  assert.equal((await p.people()).length, n);
  const undone = await p.s.call('POST', `/api/undo/${first.headers.get('x-change-id')}`);
  assert.equal(undone.status, 200);
  assert.equal((await p.people()).length, n);
  assert.equal((await p.finish()).status, 200);
  assert.equal((await p.people()).length, n);
});

test('a project that already has a person added by hand gets nobody added', async (t) => {
  const p = await started(t);
  const added = await p.s.call('POST', `/api/projects/${p.id}/people`, { template: 'engineer', name: 'Engineer', job_line: 'Build tasks.' });
  assert.equal(added.status, 201);
  await p.finish();
  const rows = await p.people();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, added.json.id);
});

test('Undo of the start takes an untouched team away with the project, and refuses once the team was changed', async (t) => {
  const a = await started(t);
  const done = await a.finish();
  assert.equal((await a.s.call('POST', `/api/undo/${done.headers.get('x-change-id')}`)).status, 200);
  assert.equal((await a.s.call('POST', `/api/undo/${a.startChange}`)).status, 200);
  assert.equal((a.s.db.prepare('SELECT count(*) AS n FROM people').get() as { n: number }).n, 0);

  // a raised count is the owner's work: nobody is lost
  const b = await started(t);
  const bdone = await b.finish();
  assert.equal((await b.s.call('POST', `/api/undo/${bdone.headers.get('x-change-id')}`)).status, 200);
  const rows = await b.people();
  assert.equal((await b.s.call('PATCH', `/api/people/${rows[2].id}`, { count: rows[2].count + 1 })).status, 200);
  assert.equal((await b.s.call('POST', `/api/undo/${b.startChange}`)).status, 409);
  assert.equal((await b.people()).length, rows.length);

  // so is a person added by hand
  const c = await started(t);
  const cdone = await c.finish();
  assert.equal((await c.s.call('POST', `/api/undo/${cdone.headers.get('x-change-id')}`)).status, 200);
  await c.s.call('POST', `/api/projects/${c.id}/people`, { template: 'engineer', name: 'Engineer', job_line: 'Build tasks.' });
  assert.equal((await c.s.call('POST', `/api/undo/${c.startChange}`)).status, 409);
});
