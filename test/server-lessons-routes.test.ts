// Lessons: list, add, change, turn off and on, each with Undo. What the list says is sent is what a build is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload, countLessonsUsed } from '../server/engine/payload.ts';
import { words } from '../shared/words.ts';
import type { WordCode } from '../shared/words.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','K','Kaiju',1)").run();
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1','N-1',1,1)").run();
  const seed = (id: string, project: string | null, text: string, active = 1) =>
    s.db.prepare("INSERT INTO lessons (id, project_id, text, source, active) VALUES (?,?,?,'feedback',?)").run(id, project, text, active);
  const list = async (p = 'p1') => (await s.call('GET', `/api/projects/${p}/lessons`)).json.lessons as any[];
  const add = (text: unknown, p = 'p1') => s.call('POST', `/api/projects/${p}/lessons`, { text });
  const patch = (id: string, body: unknown) => s.call('PATCH', `/api/lessons/${id}`, body);
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const told = () => (buildPayload(s.db, 'build', 'N-1', 'a1') as { lessons?: string[] }).lessons ?? [];
  const lines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  return { ...s, seen, seed, list, add, patch, undo, told, lines };
}

test('the list has the project and the every-project lessons, newest first, with what is sent', async (t) => {
  const s = await server(t);
  s.seed('old', 'p1', 'oldest');
  for (let i = 1; i <= 9; i++) s.seed(`n${i}`, 'p1', `lesson ${i}`);
  s.seed('all', null, 'everywhere');
  s.seed('off', 'p1', 'switched off', 0);
  s.seed('other', 'p2', 'elsewhere');
  const rows = await s.list();
  assert.deepEqual(rows.map((r) => r.id), ['off', 'all', 'n9', 'n8', 'n7', 'n6', 'n5', 'n4', 'n3', 'n2', 'n1', 'old']);
  assert.deepEqual(rows[0], { id: 'off', text: 'switched off', active: false, everyProject: false, sent: false });
  assert.deepEqual(rows[1], { id: 'all', text: 'everywhere', active: true, everyProject: true, sent: true });
  assert.deepEqual(rows.filter((r) => r.active && !r.sent).map((r) => r.id), ['old'], 'only the newest 10 go along');
  assert.deepEqual((await s.list('N')).map((r) => r.id), rows.map((r) => r.id), 'the key names the project too');
  assert.equal((await s.call('GET', '/api/projects/nope/lessons')).status, 404);
});

test('adding stores what the owner said, tells the screens, reaches the next build, and can be undone', async (t) => {
  const s = await server(t);
  const a = await s.add('  Keep   changes\n\nsmall.  ');
  assert.equal(a.status, 201);
  assert.equal(a.json.note.code, 'lesson_added');
  assert.ok(a.json.changeId);
  assert.deepEqual({ ...s.db.prepare('SELECT project_id, text, source, source_ref, active FROM lessons').get() as object },
    { project_id: 'p1', text: 'Keep changes small.', source: 'feedback', source_ref: null, active: 1 });
  assert.deepEqual(s.seen, [{ topic: 'loops' }]);
  assert.deepEqual(s.told(), ['Keep changes small.']);

  const again = await s.add('Keep changes small.');
  assert.equal(again.json.changeId, null);
  assert.equal(again.json.note.code, 'lesson_same');
  assert.equal(s.lines(), 1);

  const undone = await s.undo(a.json.changeId);
  assert.equal(undone.status, 200);
  assert.deepEqual(await s.list(), []);
  await s.undo(undone.json.changeId);
  assert.deepEqual((await s.list()).map((r) => r.text), ['Keep changes small.']);
  assert.equal((await s.add('x'.repeat(300))).status, 201, '300 characters fit');
});

test('changing, turning off and on each write one line, and each Undo puts it back', async (t) => {
  const s = await server(t);
  s.seed('l1', 'p1', 'first words');
  const changed = await s.patch('l1', { text: 'new words' });
  assert.equal(changed.json.note.code, 'lesson_changed');
  assert.deepEqual(s.told(), ['new words']);
  await s.undo(changed.json.changeId);
  assert.deepEqual(s.told(), ['first words']);

  const off = await s.patch('l1', { active: false });
  assert.equal(off.json.note.code, 'lesson_off');
  assert.deepEqual(s.told(), []);
  assert.equal((await s.list())[0].active, false, 'it is kept');
  const on = await s.patch('l1', { active: true });
  assert.equal(on.json.note.code, 'lesson_on');
  assert.deepEqual(s.told(), ['first words']);
  await s.undo(on.json.changeId);
  assert.deepEqual(s.told(), []);
  await s.patch('l1', { active: true });

  const both = await s.patch('l1', { text: 'both', active: false });
  await s.undo(both.json.changeId);
  assert.deepEqual((await s.list())[0], { id: 'l1', text: 'first words', active: true, everyProject: false, sent: true });
});

test('what is already stored writes no line and tells nobody', async (t) => {
  const s = await server(t);
  s.seed('l1', 'p1', 'same words');
  for (const body of [{ text: ' same  words ' }, { active: true }, {}]) {
    const r = await s.patch('l1', body);
    assert.equal(r.json.changeId, null);
    assert.equal(r.json.note.code, 'lesson_unchanged');
  }
  assert.equal(s.lines(), 0);
  assert.deepEqual(s.seen, []);
});

test('Undo still works after a job was sent the lesson', async (t) => {
  const s = await server(t);
  const a = await s.add('Say why.');
  const changed = await s.patch(a.json.id, { text: 'Say why, briefly.' });
  countLessonsUsed(s.db, 'p1');
  assert.equal((await s.undo(changed.json.changeId)).status, 200);
  assert.equal((s.db.prepare('SELECT used FROM lessons').get() as { used: number }).used, 1);
  assert.deepEqual(s.told(), ['Say why.']);
});

test('what cannot be a lesson is refused with its code and both wordings, and nothing changes', async (t) => {
  const s = await server(t);
  s.seed('l1', 'p1', 'stays');
  const bad: [Promise<any>, number, WordCode][] = [
    [s.add(''), 400, 'lesson_no_text'],
    [s.add('  \n '), 400, 'lesson_no_text'],
    [s.add(7), 400, 'lesson_no_text'],
    [s.add('x'.repeat(301)), 400, 'lesson_too_long'],
    [s.patch('l1', { text: '' }), 400, 'lesson_no_text'],
    [s.patch('l1', { text: 'x'.repeat(301) }), 400, 'lesson_too_long'],
    [s.patch('l1', { active: 'no' }), 400, 'lesson_bad_active'],
    [s.patch('gone', { active: false }), 404, 'refusal_lesson_gone'],
  ];
  for (const [asked, status, code] of bad) {
    const r = await asked;
    assert.equal(r.status, status, code);
    assert.equal(r.json.code, code);
    assert.equal(r.json.error, words(code).plain);
    assert.equal(r.json.tech, words(code).tech);
  }
  assert.equal((await s.add('fine', 'nope')).status, 404);
  assert.deepEqual((await s.list()).map((r) => r.text), ['stays']);
  assert.equal(s.lines(), 0);
});
