// A preset as a file: one of the owner's presets is exported, and a file is imported as a new preset that one Undo
// takes back. A damaged file is refused in both wordings and stores nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { PRESET_FILE_MAX, presetFileName } from '../shared/preset-file.ts';
import { setup } from './helpers/server.ts';

type T = { after: (f: () => void) => void };

const PEOPLE = [{ template: 'lead', count: 1 }, { template: 'engineer', count: 20 }];
const file = (over: Record<string, unknown> = {}) => JSON.stringify({ vibmngr_preset: 1, name: 'Mine', line: 'My usual team.', people: PEOPLE, ...over });

async function start(t: T) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const importFile = (text: unknown) => s.call('POST', '/api/presets/import', { file: text });
  const imported = async (text: string) => {
    const r = await importFile(text);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r;
  };
  const exported = async (id: string) => {
    const res = await s.open(`/api/presets/${id}/file`);
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const row = (id: string) => {
    const r = s.db.prepare('SELECT name, line, people, defaults, builtin FROM presets WHERE id=?').get(id) as any;
    return r && { ...r, people: JSON.parse(r.people) };
  };
  const own = () => (s.db.prepare('SELECT name FROM presets WHERE builtin=0 ORDER BY rowid').all() as { name: string }[]).map((p) => p.name);
  const stored = () => JSON.stringify([s.db.prepare('SELECT * FROM presets ORDER BY id').all(), s.db.prepare('SELECT count(*) AS n FROM changes').get()]);
  return { s, importFile, imported, exported, row, own, stored };
}

test('a saved preset that is exported and imported is the same team under a name with (2)', async (t) => {
  const p = await start(t);
  const made = await p.s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal((await p.s.call('POST', `/api/projects/${made.json.id}/finish`)).status, 200);
  const saved = await p.s.call('POST', `/api/projects/${made.json.id}/presets`, { name: 'Mine', line: 'My usual team.' });
  assert.equal(saved.status, 201, JSON.stringify(saved.json));

  const out = await p.exported(saved.json.id);
  assert.equal(out.status, 200);
  assert.equal(out.headers.get('content-disposition'), 'attachment; filename="Mine.json"');
  assert.match(out.headers.get('content-type')!, /^application\/json/);
  for (const hidden of [saved.json.id, made.json.id, 'Notch']) assert.ok(!out.text.includes(hidden), `the file holds ${hidden}`);
  assert.deepEqual(Object.keys(JSON.parse(out.text)), ['vibmngr_preset', 'name', 'line', 'people']);

  const r = await p.imported(out.text);
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.equal(r.json.left, 0);
  assert.equal(r.json.note.code, 'preset_imported');
  assert.equal(r.json.note.plain, 'Preset added: Mine (2).');
  assert.ok(r.json.note.tech);
  assert.deepEqual(p.row(r.json.id), { ...p.row(saved.json.id), name: 'Mine (2)' });
  assert.equal((await p.imported(out.text)).json.note.plain, 'Preset added: Mine (3).');
});

test('a damaged file is refused with both wordings and nothing is stored', async (t) => {
  const p = await start(t);
  const before = p.stored();
  const team = (count: number) => [{ template: 'engineer', count }];
  const cases: [string, unknown, string][] = [
    ['not JSON', '{nope', 'preset_file_unreadable'],
    ['a list', '[]', 'preset_file_unreadable'],
    ['no text at all', 7, 'preset_file_unreadable'],
    ['no version number', JSON.stringify({ name: 'Mine', people: PEOPLE }), 'preset_file_unreadable'],
    ['a newer version', file({ vibmngr_preset: 2 }), 'preset_file_newer'],
    ['too long', file().padEnd(PRESET_FILE_MAX + 1, ' '), 'preset_file_unreadable'],
    ['no people', file({ people: [] }), 'preset_file_nobody'],
    ['people that are not a list', file({ people: 'engineer' }), 'preset_file_unreadable'],
    ['an entry that is no person', file({ people: [null] }), 'preset_file_unreadable'],
    ['the same job twice', file({ people: [...team(1), ...team(1)] }), 'setup_bad_team'],
    ['a count of 0', file({ people: team(0) }), 'setup_bad_team'],
    ['a count of 21', file({ people: team(21) }), 'setup_bad_team'],
    ['no name', file({ name: undefined }), 'setup_required'],
    ['a name that is too long', file({ name: 'x'.repeat(61) }), 'setup_too_long'],
    ['a line break in the name', file({ name: 'Mine\n' }), 'preset_file_unreadable'],
    ['a control character in the line', file({ line: 'a\u0007b' }), 'preset_file_unreadable'],
    ['a line separator in the name', file({ name: 'a\u2028b' }), 'preset_file_unreadable'],
  ];
  for (const [label, text, code] of cases) {
    const r = await p.importFile(text);
    assert.deepEqual([r.status, r.json.code], [400, code], label);
    assert.ok(r.json.error && r.json.tech && r.json.error !== r.json.tech, label);
    assert.equal(r.headers.get('x-change-id'), null, label);
    assert.equal(p.stored(), before, label);
  }
  // The longest text that is read.
  await p.imported(file().padEnd(PRESET_FILE_MAX, ' '));
});

test('an unknown job is left out and counted, and odd keys do no harm', async (t) => {
  const p = await start(t);
  const people = [{ template: 'astronaut', count: 2 }, { template: 'lead', count: 1, __x: 1 }, { template: '__proto__', count: 1 }];
  const text = `{"__proto__":{"builtin":1},"constructor":1,${file({ people }).slice(1)}`;
  const r = await p.imported(text);
  assert.equal(r.json.left, 2);
  assert.equal(r.json.note.plain, 'Preset added: Mine. Left out, because this VibMngr does not know 2 of the jobs.');
  assert.deepEqual(p.row(r.json.id), { name: 'Mine', line: 'My usual team.', people: [{ template: 'lead', count: 1 }], defaults: '{}', builtin: 0 });
  assert.equal(({} as any).builtin, undefined);

  const before = p.stored();
  const none = await p.importFile(file({ people: [{ template: 'astronaut', count: 1 }, { template: 'toString', count: 1 }] }));
  assert.deepEqual([none.status, none.json.code], [400, 'preset_file_nobody']);
  assert.ok(none.json.error && none.json.tech);
  assert.equal(p.stored(), before);
});

test('Undo takes an imported preset away, and undoing that brings it back', async (t) => {
  const p = await start(t);
  const r = await p.imported(file());
  const before = p.row(r.json.id);
  const undone = await p.s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(p.own(), []);
  const again = await p.s.call('POST', `/api/undo/${undone.headers.get('x-change-id') ?? undone.json.changeId}`);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.deepEqual(p.row(r.json.id), before);
});

test('a long name that is taken stays within 60 characters', async (t) => {
  const p = await start(t);
  const long = 'x'.repeat(60);
  for (let i = 0; i < 10; i++) await p.imported(file({ name: long }));
  // The cut would fall inside the two-part character, which is then left out whole.
  const split = `${'y'.repeat(55)}😀yyy`;
  await p.imported(file({ name: split }));
  await p.imported(file({ name: split }));
  const names = p.own();
  assert.deepEqual([names[1], names[9]], [`${'x'.repeat(56)} (2)`, `${'x'.repeat(55)} (10)`]);
  assert.equal(names[11], `${'y'.repeat(55)} (2)`);
  assert.ok(names.every((n) => n.length <= 60));
});

test('a read token may export and may not import', async (t) => {
  const p = await start(t);
  const { id } = (await p.imported(file())).json;
  const token = await p.s.makeToken('read');
  const res = await p.s.raw(`/api/presets/${id}/file`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  const before = p.stored();
  const r = await p.s.withToken(token, 'POST', '/api/presets/import', { file: file() });
  assert.equal(r.status, 403);
  assert.equal(p.stored(), before);
});

test('a built-in or unknown preset has no file', async (t) => {
  const p = await start(t);
  for (const id of ['product-team', 'nothing']) {
    const r = await p.s.call('GET', `/api/presets/${id}/file`);
    assert.deepEqual([r.status, r.json.code], [404, 'preset_gone'], id);
    assert.ok(r.json.error && r.json.tech);
  }
});

test('any name gives a safe file name, and the file can be read back', async (t) => {
  const p = await start(t);
  const cases: [string, string][] = [
    ['../"Crème" \\ brûlée/..', 'Creme-brulee.json'],
    ['команда 中文', 'preset.json'],
    ['a; filename=b', 'a-filename-b.json'],
  ];
  for (const [name, wanted] of cases) {
    assert.equal(presetFileName(name), wanted);
    const { id } = (await p.imported(file({ name }))).json;
    const out = await p.exported(id);
    assert.equal(out.headers.get('content-disposition'), `attachment; filename="${wanted}"`);
    assert.ok(!out.text.includes(id));
    assert.equal(JSON.parse(out.text).name, name);
  }
  // A name stored with a line break (saving one allows it) is written on one line, so the file can be imported.
  const { id } = (await p.imported(file({ name: 'Old' }))).json;
  p.s.db.prepare('UPDATE presets SET name=? WHERE id=?').run('Two\nlines', id);
  assert.equal((await p.imported((await p.exported(id)).text)).json.note.plain, 'Preset added: Two lines.');
});
