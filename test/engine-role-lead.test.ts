import test from 'node:test';
import assert from 'node:assert/strict';
import { registerUndoable, undo } from '../server/changes.ts';
import { LEAD_CODES, LEAD_SCHEMA, applyLead, leadWords, readLeadAnswer } from '../server/engine/roles/lead.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

// The tasks table has no undo route yet. This is the smallest one that restores a task's columns and its deps, which is
// the row shape applyLead records.
registerUndoable('tasks', {
  read: (db, id) => {
    const t = db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return t ? { ...t, deps: (db.prepare('SELECT dep_id FROM task_deps WHERE task_id=? ORDER BY dep_id').all(id) as { dep_id: string }[]).map((r) => r.dep_id) } : null;
  },
  write: (db, id, row) => {
    const { deps, ...cols } = row as Record<string, unknown> & { deps: string[] };
    const names = Object.keys(cols).filter((k) => k !== 'id');
    db.prepare(`UPDATE tasks SET ${names.map((n) => `${n}=?`).join(', ')} WHERE id=?`).run(...names.map((n) => cols[n] as string | number | null), id);
    db.prepare('DELETE FROM task_deps WHERE task_id=?').run(id);
    for (const d of deps) db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(id, d);
  },
});

/** Project N with tasks N-1 (ready), N-2 (ready), N-3 (merged) and a second project with X-1. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  addTask(s.db, 'N-2', 2);
  addTask(s.db, 'N-3', 3, { stage: 'merged' });
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','X','Other',?,'development',1)").run(m.machine_id);
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES ('X-1','p2',1,'Elsewhere','ready',1,'[{\"cmd\":\"true\",\"expect\":\"exit0\"}]',1,1)").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('lead1', 'p1', 'lead', 'Lead')").run();
  c.tick(5000);
  const row = (id: string) => one<any>(s.db, 'SELECT * FROM tasks WHERE id=?', id);
  const deps = (id: string) => all<{ dep_id: string }>(s.db, 'SELECT dep_id FROM task_deps WHERE task_id=? ORDER BY dep_id', id).map((r) => r.dep_id);
  const events = (id: string) => all<any>(s.db, 'SELECT * FROM events WHERE task_id=? ORDER BY at, id', id);
  const counts = () => ['tasks', 'task_deps', 'events', 'changes'].map((t) => all(s.db, `SELECT * FROM ${t}`));
  return { s, c, ctx, row, deps, events, counts };
}
const upd = (id: string, more: object = {}) => ({ id, why: 'Because of the goals.', ...more });

test('the schema asks for exactly the settable fields, in the form strict providers accept', () => {
  const item = (LEAD_SCHEMA.properties as any).updates.items;
  assert.deepEqual(Object.keys(item.properties).sort(), ['allow_test_edits', 'deps', 'effort', 'id', 'model_tier', 'priority', 'priority_reason', 'why']);
  for (const never of ['stage', 'checks', 'files', 'attempts', 'assignee', 'risk']) assert.ok(!(never in item.properties), never);
  const walk = (node: any) => {
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual(node.required, Object.keys(node.properties));
      Object.values(node.properties).forEach(walk);
    }
    if (node.type === 'array') walk(node.items);
  };
  walk(LEAD_SCHEMA);
});

test('allowed fields are applied; stage and risk are reported as ignored and not applied', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyLead(w.ctx, 'p1', {
    updates: [upd('N-1', { priority: 'critical', priority_reason: 'It blocks the first goal.', model_tier: 'strong', effort: 'high', allow_test_edits: true, deps: ['N-2'], stage: 'dropped', risk: 'high', checks: [] })],
    extra: 1,
  }, { personId: 'lead1' });
  assert.ok(r.ok);
  assert.deepEqual(r.ignored.sort(), ['extra', 'updates[0].checks', 'updates[0].risk', 'updates[0].stage']);
  assert.equal(r.report?.code, 'lead_ignored');
  assert.equal(r.applied.length, 1);
  const t1 = w.row('N-1');
  assert.deepEqual([t1.priority, t1.model_tier, t1.effort, t1.allow_test_edits, t1.stage, t1.risk], ['critical', 'strong', 'high', 1, 'ready', null]);
  assert.equal(t1.priority_reason_tech, 'critical (lead): It blocks the first goal.');
  assert.equal(t1.updated_at, w.c.now);
  assert.deepEqual(w.deps('N-1'), ['N-2']);
});

test('null fields stay as they are, and an update that changes nothing writes no event and no undo line', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { priority: null, effort: null, deps: null }), upd('N-2', { priority: 'medium', deps: [], allow_test_edits: false })] });
  assert.ok(r.ok);
  assert.equal(r.applied.length, 0);
  assert.equal(all(w.s.db, 'SELECT * FROM events').length, 0);
  assert.equal(all(w.s.db, 'SELECT * FROM changes').length, 0);
  assert.equal(w.row('N-1').updated_at, w.row('N-1').created_at);
});

test('an update for a task of another project is refused and the first update still applies', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { priority: 'low' }), upd('X-1', { priority: 'critical' }), upd('N-99', { priority: 'high' })] });
  assert.ok(r.ok);
  assert.deepEqual(r.applied.map((a) => a.id), ['N-1']);
  assert.deepEqual(r.skipped.map((a) => a.id), ['X-1', 'N-99']);
  for (const k of r.skipped) { assert.equal(k.code, 'lead_skip_unknown'); assert.ok(k.tech && k.plain.endsWith('.')); assert.match(k.plain, /Nothing was changed/); }
  assert.equal(w.row('N-1').priority, 'low');
  assert.equal(w.row('X-1').priority, 'medium');
});

test('a merged task is skipped', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-3', { priority: 'critical' })] });
  assert.ok(r.ok);
  assert.equal(r.applied.length, 0);
  assert.equal(r.skipped[0].code, 'lead_skip_closed');
  assert.equal(w.row('N-3').priority, 'medium');
  assert.equal(w.events('N-3').length, 0);
});

test('deps A->B then B->A: the second is refused with the circle named, its other fields apply, the first dep stays', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { deps: ['N-2'] }), upd('N-2', { deps: ['N-1'], effort: 'max' })] });
  assert.ok(r.ok);
  assert.deepEqual(w.deps('N-1'), ['N-2']);
  assert.deepEqual(w.deps('N-2'), []);
  assert.equal(r.refused.length, 1);
  const f = r.refused[0];
  assert.equal(f.id, 'N-2');
  assert.equal(f.code, 'lead_deps_circle');
  assert.match(f.tech, /N-2 -> N-1 -> N-2/);
  assert.match(f.plain, /"Task N-1"/);
  assert.match(f.plain, /"Task N-2"/);
  assert.match(f.plain, /unchanged\.$/);
  assert.equal(w.row('N-2').effort, 'max', 'the other fields of a refused update are applied');
  assert.equal(r.applied.find((a) => a.id === 'N-2')?.refused?.code, 'lead_deps_circle');
});

test('a longer circle through task_deps is found, and a new dep on an unrelated task is not', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-4', 4);
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-2','N-4'), ('N-4','N-1')").run();
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { deps: ['N-2'] })] });
  assert.ok(r.ok);
  assert.match(r.refused[0].tech, /N-1 -> N-2 -> N-4 -> N-1/);
  assert.deepEqual(w.deps('N-1'), []);
  const ok = applyLead(w.ctx, 'p1', { updates: [upd('N-2', { deps: ['N-4', 'N-3'] })] });
  assert.ok(ok.ok);
  assert.equal(ok.refused.length, 0);
  assert.deepEqual(w.deps('N-2'), ['N-3', 'N-4']);
});

test('a self-dependency is refused', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { deps: ['N-1'] })] });
  assert.ok(r.ok);
  assert.equal(r.refused[0].code, 'lead_deps_circle');
  assert.match(r.refused[0].plain, /wait for itself/);
  assert.deepEqual(w.deps('N-1'), []);
  assert.equal(r.applied.length, 0);
});

test('a dep on a task of another project or one that does not exist is refused', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { deps: ['X-1'] }), upd('N-2', { deps: ['N-99'] })] });
  assert.ok(r.ok);
  assert.deepEqual(r.refused.map((x) => x.code), ['lead_deps_unknown', 'lead_deps_unknown']);
  assert.deepEqual([w.deps('N-1'), w.deps('N-2')], [[], []]);
});

test('an answer that cannot be read changes and writes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.counts();
  const bad: unknown[] = [
    'text', null, [], { updates: 'N-1' }, {},
    { updates: [upd('N-1', { priority: 'urgent' })] },
    { updates: [upd('N-1', { priority: 'low' }), 'N-2'] },
    { updates: [upd('N-1', { priority: 'low' }), { id: 'N-2' }] },
    { updates: [upd('N-1', { deps: 'N-2' })] },
    { updates: [upd('N-1', { allow_test_edits: 'yes' })] },
    { updates: [upd('N-1', { model_tier: 'huge' })] },
  ];
  for (const raw of bad) {
    const r = applyLead(w.ctx, 'p1', raw);
    assert.equal(r.ok, false, JSON.stringify(raw));
    if (!r.ok) { assert.equal(r.code, 'lead_invalid'); assert.match(r.plain, /nothing was changed\.$/); }
  }
  assert.deepEqual(w.counts(), before);
  assert.ok(!readLeadAnswer({ updates: [upd('N-1', { priority: 'urgent' })] }).updates);
});

test('events: priority when the priority changed, otherwise moved, by the lead person or the system, with all wordings', (t) => {
  const w = world(); t.after(w.s.close);
  applyLead(w.ctx, 'p1', { updates: [upd('N-1', { priority: 'high', model_tier: 'small' })] }, { personId: 'lead1' });
  applyLead(w.ctx, 'p1', { updates: [upd('N-2', { effort: 'low', allow_test_edits: true })] });
  const [a] = w.events('N-1'); const [b] = w.events('N-2');
  assert.deepEqual([a.kind, a.actor_kind, a.actor_id, a.text_code, a.text_plain_by], ['priority', 'person', 'lead1', 'lead_priority', 'template']);
  assert.equal(a.text_tech, 'high (lead): Because of the goals.');
  assert.match(a.text_plain, /^The lead marked it High, .*\.$/);
  assert.deepEqual([b.kind, b.actor_kind, b.actor_id, b.text_code], ['moved', 'system', null, 'lead_moved']);
  assert.match(b.text_tech, /effort, allow_test_edits/);
  assert.equal(b.text_plain, 'The lead changed how much thinking it gets and whether it may change existing tests for this task.');
  assert.equal(w.events('N-1').length + w.events('N-2').length, 2);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'tasks'));
});

test('every code has a technical and a plain wording; plain ends with a full stop and holds no id', () => {
  for (const code of LEAD_CODES) {
    const x = leadWords(code, { priority: 'high', detail: 'N-1', fields: ['effort'], circle: ['N-1', 'N-2', 'N-1'], circleTitles: ['One', 'Two'] });
    assert.equal(x.code, code);
    assert.ok(x.tech.length > 0);
    assert.ok(x.plain.endsWith('.'), code);
    assert.ok(!/N-\d/.test(x.plain), code);
  }
});

test('Undo restores a task and what it waited for', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-1','N-3')").run();
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { priority: 'critical', effort: 'max', deps: ['N-2'] })] });
  assert.ok(r.ok);
  assert.deepEqual(w.deps('N-1'), ['N-2']);
  undo(w.s.db, r.applied[0].changeId);
  const t1 = w.row('N-1');
  assert.deepEqual([t1.priority, t1.effort, t1.updated_at], ['medium', null, t1.created_at]);
  assert.deepEqual(w.deps('N-1'), ['N-3']);
});
