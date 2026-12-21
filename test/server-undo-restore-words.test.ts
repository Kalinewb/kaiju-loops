// The refusals of an Undo that cannot put a row back carry a word code, a technical and a plain wording (AGENTS.md rule 2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { RESTORE_CODES, isWordCode, words } from '../shared/words.ts';
import { applyLead } from '../server/engine/roles/lead.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

test('every restore code has a technical and a different plain wording, in plain words', () => {
  assert.equal(RESTORE_CODES.length, 5);
  for (const code of RESTORE_CODES) {
    assert.ok(isWordCode(code), code);
    const w = words(code);
    assert.ok(w.tech.trim(), `${code}: tech`);
    assert.ok(w.plain.trim(), `${code}: plain`);
    assert.notEqual(w.tech, w.plain, code);
    assert.match(w.plain, /Nothing was changed\.$/, code);
    assert.doesNotMatch(w.plain, /table|`/i, code);
  }
});

function expectRefusal(r: { status: number; json: any }, code: (typeof RESTORE_CODES)[number]) {
  assert.equal(r.status, 409);
  const w = words(code);
  assert.equal(r.json.error, w.plain);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
}

async function rig(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5 });
  return s;
}

test('a loop setting whose preset was removed is refused as restore_team_gone', async (t) => {
  const s = await rig(t);
  s.db.prepare("INSERT INTO presets (id, name) VALUES ('small', 'Small team'), ('big', 'Big team')").run();
  const url = '/api/loops/p1/settings';
  assert.equal((await s.call('PATCH', url, { preset_id: 'small' })).status, 200);
  const change = await s.call('PATCH', url, { preset_id: 'big' });
  assert.equal(change.status, 200);
  s.db.prepare("DELETE FROM presets WHERE id='small'").run();
  expectRefusal(await s.call('POST', `/api/undo/${change.headers.get('x-change-id')}`), 'restore_team_gone');
});

test('a task assignment whose person was removed is refused as restore_person_gone', async (t) => {
  const s = await rig(t);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('pe1','p1','engineer','Ada')").run();
  const r = await s.call('POST', '/api/tasks/N-1/assign', { to: 'pe1' });
  assert.equal(r.status, 200);
  const away = await s.call('POST', '/api/tasks/N-1/assign', { to: 'auto' });
  assert.equal(away.status, 200);
  s.db.prepare("DELETE FROM people WHERE id='pe1'").run();
  expectRefusal(await s.call('POST', `/api/undo/${away.json.changeId}`), 'restore_person_gone');
});

test('a lead change whose old deps would close a circle is refused as restore_circle', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, clock());
  seedProject(s.db, joinMachine(s.db).machine_id);
  addTask(s.db, 'N-2', 2);
  addTask(s.db, 'N-3', 3);
  s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-1','N-3')").run();
  const r = applyLead(ctx, 'p1', { updates: [{ id: 'N-1', why: 'Because of the goals.', deps: ['N-2'] }] });
  assert.ok(r.ok);
  s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-3','N-1')").run();
  expectRefusal(await s.call('POST', `/api/undo/${r.applied[0].changeId}`), 'restore_circle');
  assert.equal(one<{ n: number }>(s.db, "SELECT count(*) AS n FROM task_deps WHERE task_id='N-1' AND dep_id='N-2'").n, 1);
});

test('no file under server/ declares CANNOT_RESTORE or WOULD_CIRCLE as a sentence', () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []; });
  const bad = walk('server').filter((f) => /\b(CANNOT_RESTORE|WOULD_CIRCLE)\b/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(bad, []);
});
