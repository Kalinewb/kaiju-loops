// "Save this setup as my preset": a loop's working team is saved as the owner's own preset, listed, chosen for another
// project and removed, and one Undo takes each change back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { PRESET_REFUSAL_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

type T = { after: (f: () => void) => void };

async function start(t: T) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const project = async (name: string) => {
    const made = await s.call('POST', '/api/projects', { name, repo_url: `https://github.com/example/${name.toLowerCase()}.git` });
    assert.equal(made.status, 201);
    assert.equal((await s.call('POST', `/api/projects/${made.json.id}/finish`)).status, 200);
    return made.json.id as string;
  };
  const id = await project('Notch');
  const people = async (of = id) => (await s.call('GET', `/api/projects/${of}/people`)).json.people as any[];
  const save = (body: unknown = { name: 'Mine' }, of = id) => s.call('POST', `/api/projects/${of}/presets`, body);
  const saved = async () => (await s.call('GET', '/api/presets')).json.presets as any[];
  const choose = async (of: string, preset_id: string) => {
    const r = await s.call('PATCH', `/api/loops/${of}/settings`, { preset_id });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const undo = (r: { headers: Headers }) => s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  const stored = () => JSON.stringify([s.db.prepare('SELECT * FROM presets ORDER BY id').all(), s.db.prepare('SELECT count(*) AS n FROM changes').get()]);
  return { s, id, project, people, save, saved, choose, undo, stored };
}

/** Changes the team: the reviewer rests, a second engineer row, and one person with a job of the owner's own. */
async function changeTeam(p: Awaited<ReturnType<typeof start>>) {
  const reviewer = (await p.people()).find((x) => x.template === 'reviewer');
  assert.equal((await p.s.call('PATCH', `/api/people/${reviewer.id}`, { working: false })).status, 200);
  for (const body of [{ template: 'engineer', name: 'Second', job_line: 'Build.' }, { template: 'custom', name: 'Sam', job_line: 'Bake bread.' }]) {
    const r = await p.s.call('POST', `/api/projects/${p.id}/people`, body);
    assert.equal(r.status, 201, JSON.stringify(r.json));
  }
}

const TEAM = [
  { template: 'product-manager', count: 1 }, { template: 'lead', count: 1 }, { template: 'engineer', count: 4 },
  { template: 'qa-tester', count: 1 }, { template: 'feature-designer', count: 1 },
];
const PEOPLE = 'Product manager, Lead, 4 engineers, QA tester, Feature designer';

test('saving a changed team stores its working jobs and counts, names who is left out and leaves the loop alone', async (t) => {
  const p = await start(t);
  await changeTeam(p);
  const settings = async () => (await p.s.call('GET', `/api/loops/${p.id}/settings`)).json.values;
  const before = [await p.people(), await settings()];
  const r = await p.save({ name: '  Mine  ', line: 'My usual team.' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.equal(r.json.note.code, 'preset_saved');
  assert.equal(r.json.note.plain, 'Preset saved. It keeps who is in the team and how many. Left out, because their job is your own: Sam.');
  assert.ok(r.json.note.tech);
  const row = p.s.db.prepare('SELECT name, line, people, defaults, builtin FROM presets WHERE id=?').get(r.json.id) as any;
  assert.deepEqual({ ...row, people: JSON.parse(row.people) }, { name: 'Mine', line: 'My usual team.', people: TEAM, defaults: '{}', builtin: 0 });
  assert.deepEqual([await p.people(), await settings()], before);
  assert.deepEqual(await p.saved(), [{ id: r.json.id, name: 'Mine', line: 'My usual team.', people: PEOPLE, usedBy: [] }]);
});

test('counts stop at the most a team holds, and the note says nothing about anyone when all are saved', async (t) => {
  const p = await start(t);
  p.s.db.prepare("UPDATE people SET count=15 WHERE project_id=? AND template='engineer'").run(p.id);
  assert.equal((await p.s.call('POST', `/api/projects/${p.id}/people`, { template: 'engineer', name: 'More', job_line: 'Build.', count: 15 })).status, 201);
  const r = await p.save();
  assert.equal(r.json.note.plain, 'Preset saved. It keeps who is in the team and how many.');
  const people = JSON.parse((p.s.db.prepare('SELECT people FROM presets WHERE id=?').get(r.json.id) as any).people);
  assert.equal(people.find((m: any) => m.template === 'engineer').count, 20);
});

test('the list is by name, and a people list that cannot be read says nothing', async (t) => {
  const p = await start(t);
  await p.save({ name: 'Zed' });
  await p.save({ name: 'Alpha' });
  p.s.db.prepare("UPDATE presets SET people='{}' WHERE name='Zed'").run();
  assert.deepEqual((await p.saved()).map((x) => [x.name, x.people === '']), [['Alpha', false], ['Zed', true]]);
});

test('the new preset is a choice on the Loop page, and choosing it gives another project this team', async (t) => {
  const p = await start(t);
  await changeTeam(p);
  const { id } = (await p.save()).json;
  const other = await p.project('Ledger');
  const option = (await p.s.call('GET', `/api/loops/${other}/settings`)).json.choices.presets.find((o: any) => o.value === id);
  assert.deepEqual(option, { value: id, label: 'Mine', help: `People: ${PEOPLE}.` });
  await p.choose(other, id);
  const working = (await p.people(other)).filter((x) => x.working).map((x) => ({ template: x.template, count: x.count }));
  const byJob = (l: { template: string }[]) => [...l].sort((a, b) => a.template.localeCompare(b.template));
  assert.deepEqual(byJob(working), byJob(TEAM));
  assert.deepEqual((await p.saved())[0].usedBy, ['Ledger']);
});

test('Undo removes a saved preset and Undo of that brings it back; the same holds for a removal', async (t) => {
  const p = await start(t);
  const r = await p.save();
  const listed = await p.saved();
  const undone = await p.undo(r);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(await p.saved(), []);
  assert.equal((await p.undo(undone)).status, 200);
  assert.deepEqual(await p.saved(), listed);
  const removed = await p.s.call('DELETE', `/api/presets/${r.json.id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.equal(removed.headers.get('x-change-id'), removed.json.changeId);
  assert.deepEqual([removed.json.note.code, removed.json.note.plain], ['preset_removed', 'Preset removed.']);
  assert.deepEqual(await p.saved(), []);
  assert.equal((await p.undo(removed)).status, 200);
  assert.deepEqual(await p.saved(), listed);
});

test('a removal cannot be undone once the name is taken again', async (t) => {
  const p = await start(t);
  const { id } = (await p.save()).json;
  const removed = await p.s.call('DELETE', `/api/presets/${id}`);
  assert.equal((await p.save({ name: 'MINE' })).status, 201);
  const before = p.stored();
  const r = await p.undo(removed);
  assert.deepEqual([r.status, r.json.code], [409, 'restore_newer_work']);
  assert.equal(p.stored(), before);
});

test('every refusal has its code and both wordings, and stores and logs nothing', async (t) => {
  const p = await start(t);
  assert.equal((await p.save({ name: 'Étude' })).status, 201);
  const empty = await p.project('Empty');
  p.s.db.prepare('UPDATE people SET working=0 WHERE project_id=?').run(empty);
  p.s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('own', ?, 'custom', 'Sam')").run(empty);
  const before = p.stored();
  const cases: [string, number, string, () => Promise<any>][] = [
    ['a taken name', 409, 'preset_name_taken', () => p.save({ name: 'éTUDE' })],
    ['a built-in name', 409, 'preset_name_taken', () => p.save({ name: 'product TEAM' })],
    ['nobody to save', 409, 'preset_nobody', () => p.save({ name: 'Other' }, empty)],
    ['no name', 400, 'setup_required', () => p.save({})],
    ['a blank name', 400, 'setup_required', () => p.save({ name: '   ' })],
    ['a long name', 400, 'setup_too_long', () => p.save({ name: 'x'.repeat(61) })],
    ['a long line', 400, 'setup_too_long', () => p.save({ name: 'Other', line: 'x'.repeat(201) })],
    ['a line that is not text', 400, 'setup_wrong_type', () => p.save({ name: 'Other', line: null })],
    ['another key', 400, 'preset_unknown_field', () => p.save({ name: 'Other', people: [] })],
    ['an unknown project', 404, 'refusal_project_gone', () => p.save({ name: 'Other' }, 'nothing')],
    ['an unknown preset', 404, 'preset_gone', () => p.s.call('DELETE', '/api/presets/nothing')],
    ['a built-in preset', 409, 'preset_builtin', () => p.s.call('DELETE', '/api/presets/product-team')],
  ];
  for (const [label, status, code, run] of cases) {
    const r = await run();
    assert.deepEqual([r.status, r.json.code], [status, code], label);
    assert.ok(r.json.error && r.json.tech, label);
    assert.equal(r.headers.get('x-change-id'), null, label);
    assert.equal(p.stored(), before, label);
  }
  for (const code of PRESET_REFUSAL_CODES) assert.ok(words(code).plain && words(code).tech, code);
});

test('a preset in use cannot be removed, nor taken away by Undo of the save', async (t) => {
  const p = await start(t);
  const r = await p.save();
  await p.choose(p.id, r.json.id);
  await p.choose(await p.project('Ledger'), r.json.id);
  const before = p.stored();
  for (const refused of [await p.s.call('DELETE', `/api/presets/${r.json.id}`), await p.undo(r)]) {
    assert.deepEqual([refused.status, refused.json.code], [409, 'preset_in_use']);
    assert.equal(refused.json.error, 'This preset is in use by Ledger, Notch. Choose another preset there first. Nothing was changed.');
    assert.ok(refused.json.tech);
    assert.equal(p.stored(), before);
  }
  await p.choose(p.id, 'product-team');
  await p.choose((p.s.db.prepare("SELECT id FROM projects WHERE name='Ledger'").get() as any).id, 'product-team');
  assert.equal((await p.undo(r)).status, 200);
  assert.deepEqual(await p.saved(), []);
});

test('a preset no loop uses any more can be removed', async (t) => {
  const p = await start(t);
  const { id } = (await p.save()).json;
  await p.choose(p.id, id);
  await p.choose(p.id, 'product-team');
  assert.equal((await p.s.call('DELETE', `/api/presets/${id}`)).status, 200);
});

test('built-in teams are not listed, and a read token may look but not save or remove', async (t) => {
  const p = await start(t);
  assert.deepEqual(await p.saved(), []);
  const { id } = (await p.save()).json;
  const read = await p.s.makeToken('read');
  const before = p.stored();
  assert.equal((await p.s.withToken(read, 'GET', '/api/presets')).status, 200);
  assert.equal((await p.s.withToken(read, 'POST', `/api/projects/${p.id}/presets`, { name: 'Other' })).status, 403);
  assert.equal((await p.s.withToken(read, 'DELETE', `/api/presets/${id}`)).status, 403);
  assert.equal(p.stored(), before);
});
