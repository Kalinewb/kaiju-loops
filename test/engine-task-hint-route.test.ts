// POST /api/tasks/:id/hint: the owner's hint for a task's next attempt, trimmed, with Undo, plain refusals.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Words } from '../shared/api.ts';
import { HINT_REFUSAL_CODES, words } from '../shared/words.ts';
import { buildPayload } from '../server/engine/payload.ts';
import { clock, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const both = (w: Words, what: string) => { assert.ok(w.tech.trim(), `${what}: no technical wording`); assert.ok(w.plain.trim(), `${what}: no plain wording`); };

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const hint = (text: unknown, id = 'N-1') => s.call('POST', `/api/tasks/${id}/hint`, { text });
  const stored = () => one<{ hint: string | null }>(s.db, "SELECT hint FROM tasks WHERE id='N-1'").hint;
  return { ...s, hint, stored };
}

test('a hint is saved trimmed, answers a note in both wordings, and the task detail still reads', async (t) => {
  const s = await server(t);
  const r = await s.hint('  look at the parser first  ');
  assert.equal(r.status, 200);
  assert.ok(r.json.changeId);
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.equal(r.json.note.code, 'hint_saved'); both(r.json.note, 'note');
  assert.match(r.json.note.plain, /next attempt/); assert.match(r.json.note.plain, /already at work does not see it/);
  assert.equal(s.stored(), 'look at the parser first');
  assert.equal((await s.call('GET', '/api/tasks/N-1')).status, 200);
});

test('Undo restores the old hint, null included, and a newer hint replaces the older one', async (t) => {
  const s = await server(t);
  assert.equal(s.stored(), null);
  const first = await s.hint('one');
  const second = await s.hint('two');
  assert.equal(s.stored(), 'two');
  assert.equal((await s.call('POST', `/api/undo/${second.json.changeId}`)).status, 200);
  assert.equal(s.stored(), 'one');
  assert.equal((await s.call('POST', `/api/undo/${first.json.changeId}`)).status, 200);
  assert.equal(s.stored(), null);
});

test('a newer change to another column survives Undo', async (t) => {
  const s = await server(t);
  const r = await s.hint('steer');
  s.db.prepare("UPDATE tasks SET title='Renamed' WHERE id='N-1'").run();
  assert.equal((await s.call('POST', `/api/undo/${r.json.changeId}`)).status, 200);
  assert.equal(s.stored(), null);
  assert.equal(one<{ title: string }>(s.db, "SELECT title FROM tasks WHERE id='N-1'").title, 'Renamed');
});

test('the same hint twice changes nothing and gives no change id; a change tells the open screens', async (t) => {
  const s = await server(t);
  const topics = () => s.hub.since(0).map((e: any) => e.topic ?? e.message?.topic).filter((x: string) => x === 'tasks').length;
  const n = topics();
  await s.hint('x');
  assert.equal(topics(), n + 1);
  const again = await s.hint(' x ');
  assert.equal(again.status, 200); assert.equal(again.json.changeId, null); both(again.json.note, 'note');
  assert.equal(again.json.note.code, 'hint_same');
  assert.equal(again.json.note.plain, 'This hint is already saved. The next attempt at this task will read it.');
  assert.equal(again.json.note.tech, 'hint unchanged: the task already holds this text');
  assert.equal(again.headers.get('x-change-id'), null);
  assert.equal(topics(), n + 1);
});

test('each refusal answers its code with both wordings and changes nothing', async (t) => {
  const s = await server(t);
  await s.hint('kept');
  const lines = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  const before = lines();
  const check = (r: { status: number; json: any }, status: number, code: (typeof HINT_REFUSAL_CODES)[number]) => {
    assert.equal(r.status, status, code);
    assert.equal(r.json.code, code);
    assert.equal(r.json.error, words(code).plain);
    assert.equal(r.json.tech, words(code).tech);
    both({ tech: r.json.tech, plain: r.json.error }, code);
  };
  for (const bad of [undefined, null, 7, '', '   ', ['x']]) check(await s.hint(bad), 400, 'hint_no_text');
  check(await s.hint('x'.repeat(1001)), 400, 'hint_too_long');
  assert.equal((await s.hint('x'.repeat(1000))).status, 200);
  await s.hint('kept');
  check(await s.hint('a', 'N-999'), 404, 'refusal_task_gone');
  for (const stage of ['merged', 'dropped']) {
    s.db.prepare("UPDATE tasks SET stage=? WHERE id='N-1'").run(stage);
    check(await s.hint('late'), 409, 'hint_task_ended');
  }
  for (const code of HINT_REFUSAL_CODES) both(words(code), code);
  assert.equal(s.stored(), 'kept');
  assert.equal(lines(), before + 2); // only the 1000-character hint and "kept" again; the refusals wrote nothing
});

test('the hint reaches the build payload', async (t) => {
  const s = await server(t);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1','N-1',1,?)").run(clock().now);
  assert.equal((buildPayload(s.db, 'build', 'N-1', 'a1') as any).task.hint, null);
  await s.hint(' mind the cache ');
  assert.equal((buildPayload(s.db, 'build', 'N-1', 'a1') as any).task.hint, 'mind the cache');
});
