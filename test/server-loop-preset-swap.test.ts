// Choosing another preset on the Loop page changes the people of a finished project, and one Undo takes all of it back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PRESETS } from '../shared/presets.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { setup } from './helpers/server.ts';

type T = { after: (f: () => void) => void };

async function project(t: T, { finished = true } = {}) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  const finish = async () => assert.equal((await s.call('POST', `/api/projects/${id}/finish`)).status, 200);
  if (finished) await finish();
  const people = async () => (await s.call('GET', `/api/projects/${id}/people`)).json.people as any[];
  const person = async (template: string) => (await people()).find((p) => p.template === template);
  const settings = async () => (await s.call('GET', `/api/loops/${id}/settings`)).json.values as Record<string, any>;
  const change = async (body: Record<string, unknown>) => {
    const r = await s.call('PATCH', `/api/loops/${id}/settings`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const edit = async (personId: string, body: Record<string, unknown>) => assert.equal((await s.call('PATCH', `/api/people/${personId}`, body)).status, 200);
  const undo = (r: { headers: Headers }) => s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  const lines = () => s.db.prepare("SELECT before, after FROM changes WHERE table_name='loop_settings' ORDER BY rowid").all() as { before: string; after: string }[];
  const all = async () => ({ people: await people(), settings: await settings() });
  return { s, id, finish, people, person, settings, change, edit, undo, lines, all };
}

const membersOf = (preset: string) => BUILTIN_PRESETS.find((p) => p.id === preset)!.people;
const byJob = (list: readonly { template: string; count: number }[]) =>
  list.map((p) => `${p.template} x${p.count}`).sort();
const working = (rows: any[]) => byJob(rows.filter((p) => p.working));

test('another preset on a finished project: its jobs and counts work, the shared people stay, the others rest', async (t) => {
  const p = await project(t);
  const before = await p.people();
  const r = await p.change({ preset_id: 'maintenance-team' });
  assert.equal(r.json.values.preset_id, 'maintenance-team');
  assert.equal(r.json.values.engineers_max, 2);
  const after = await p.people();
  assert.deepEqual(working(after), byJob(membersOf('maintenance-team')));
  for (const job of ['lead', 'reviewer', 'product-manager']) {
    assert.equal(after.find((x) => x.template === job).id, before.find((x) => x.template === job).id, job);
  }
  assert.equal(after.find((x) => x.template === 'feature-designer').working, false);
  assert.ok(before.every((x) => after.some((y) => y.id === x.id)), 'nobody is deleted');
  assert.equal(p.lines().length, 1);
});

test('one Undo puts back every person and setting and removes the added people; Undo of it makes the change again', async (t) => {
  const p = await project(t);
  const start = await p.all();
  assert.equal(start.settings.engineers_max, 3);
  const r = await p.change({ preset_id: 'maintenance-team' });
  const swapped = await p.all();
  const undone = await p.undo(r);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(await p.all(), start);
  const redone = await p.undo(undone);
  assert.equal(redone.status, 200, JSON.stringify(redone.json));
  assert.deepEqual(await p.all(), swapped);
});

test('what the owner changed or added is kept: a renamed Reviewer and a Translator', async (t) => {
  const p = await project(t);
  const reviewer = await p.person('reviewer');
  await p.edit(reviewer.id, { name: 'Robin', instructions: 'Be strict about tests.' });
  const added = await p.s.call('POST', `/api/projects/${p.id}/people`, { template: 'translator', name: 'Translator', job_line: 'Translate.' });
  assert.equal(added.status, 201);
  await p.change({ preset_id: 'maintenance-team' });
  const now = await p.person('reviewer');
  assert.deepEqual([now.id, now.name, now.instructions, now.working], [reviewer.id, 'Robin', 'Be strict about tests.', true]);
  // The translator only reads, so the team's list also names the checking loop they look around in.
  assert.deepEqual(await p.person('translator'), { ...added.json, checkLoop: 'Checks every 10 merges' });
});

test('when nobody with a job works the first works again, and two people with one job keep their counts', async (t) => {
  const p = await project(t);
  const first = await p.person('engineer');
  const second = await p.s.call('POST', `/api/projects/${p.id}/people`, { template: 'engineer', name: 'Second', job_line: 'Build.' });
  await p.edit(first.id, { working: false });
  await p.edit(second.json.id, { working: false });
  await p.change({ preset_id: 'maintenance-team' });
  const engineers = (await p.people()).filter((x) => x.template === 'engineer');
  assert.deepEqual(engineers.map((x) => [x.id, x.working, x.count]), [[first.id, true, 3], [second.json.id, false, 1]]);
});

test('an engineer count the owner changed is kept, and so is a number of engineers the owner chose', async (t) => {
  const counted = await project(t);
  await counted.edit((await counted.person('engineer')).id, { count: 5 });
  await counted.change({ preset_id: 'maintenance-team' });
  assert.equal((await counted.person('engineer')).count, 5);
  assert.equal((await counted.settings()).engineers_max, 3);

  const chosen = await project(t);
  await chosen.change({ engineers_max: 1 });
  await chosen.change({ preset_id: 'maintenance-team' });
  assert.equal((await chosen.person('engineer')).count, 2);
  assert.equal((await chosen.settings()).engineers_max, 1);

  const sent = await project(t);
  await sent.change({ preset_id: 'maintenance-team', engineers_max: 3 });
  assert.equal((await sent.settings()).engineers_max, 3);

  const followed = await project(t);
  await followed.change({ preset_id: 'release-push' });
  assert.equal((await followed.settings()).engineers_max, 6);
});

test('Undo is refused when an added person has a model run, and changes nothing', async (t) => {
  const p = await project(t);
  const r = await p.change({ preset_id: 'maintenance-team' });
  const auditor = await p.person('security-auditor');
  p.s.db.prepare("INSERT INTO model_runs (id, project_id, person_id, role, started_at) VALUES ('run1', ?, ?, 'build', 1)").run(p.id, auditor.id);
  const state = await p.all();
  const refused = await p.undo(r);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'refusal_person_in_use');
  assert.deepEqual(await p.all(), state);
  assert.equal(p.lines().length, 1);
});

test('Undo is refused when one of the touched people was changed since', async (t) => {
  const p = await project(t);
  const r = await p.change({ preset_id: 'maintenance-team' });
  await p.edit((await p.person('security-auditor')).id, { name: 'Sam' });
  const state = await p.all();
  const refused = await p.undo(r);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'undo_changed_since');
  assert.deepEqual(await p.all(), state);
});

test('a project still being set up gets nobody, and finishing gives the chosen team', async (t) => {
  const p = await project(t, { finished: false });
  await p.change({ preset_id: 'maintenance-team' });
  assert.deepEqual(await p.people(), []);
  assert.equal('team' in JSON.parse(p.lines()[0].after), false);
  await p.finish();
  assert.deepEqual(working(await p.people()), byJob(membersOf('maintenance-team')));
});

test('a preset without readable people changes only the preset, and the same preset again changes nothing', async (t) => {
  const p = await project(t);
  const insert = p.s.db.prepare('INSERT INTO presets (id, name, people) VALUES (?, ?, ?)');
  insert.run('empty', 'Empty', '[]');
  insert.run('unreadable', 'Unreadable', '{}');
  insert.run('strangers', 'Strangers', '[null, {"template": "wizard", "count": 1}]');
  for (const preset of ['empty', 'unreadable', 'strangers']) {
    const start = await p.all();
    await p.change({ preset_id: preset });
    assert.deepEqual(await p.all(), { people: start.people, settings: { ...start.settings, preset_id: preset } }, preset);
    assert.equal('team' in JSON.parse(p.lines().at(-1)!.after), false);
  }
  const lines = p.lines().length;
  const again = await p.change({ preset_id: 'strangers' });
  assert.equal(again.headers.get('x-change-id'), null);
  assert.equal(p.lines().length, lines);
});

test('choosing Product team again brings the resting Feature designer back without a second one', async (t) => {
  const p = await project(t);
  const designer = await p.person('feature-designer');
  await p.change({ preset_id: 'maintenance-team' });
  await p.change({ preset_id: 'product-team' });
  const rows = await p.people();
  assert.deepEqual(rows.filter((x) => x.template === 'feature-designer').map((x) => [x.id, x.working]), [[designer.id, true]]);
  assert.deepEqual(working(rows), byJob(membersOf('product-team')));
  assert.equal((await p.settings()).engineers_max, 3);
});
