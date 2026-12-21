// A stored checks list, file list, area list, checks result or verdict that is damaged must not stop a payload or a prompt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload, lastFailure } from '../server/engine/payload.ts';
import { applyTriage, buildTriagePrompt } from '../server/engine/roles/pm.ts';
import { buildSplitPrompt } from '../server/engine/roles/split.ts';
import { storedChecks } from '../server/engine/stored-list.ts';
import { setup } from './helpers/server.ts';
import { addTask, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const DAMAGED = ['{}', 'null', '"x"', 'not json'];
const GOOD = [{ cmd: 'a', expect: 'exit0' }];

test('storedChecks keeps the well-formed entries and gives an empty list for anything else', () => {
  assert.deepEqual(storedChecks('[{"cmd":"a","expect":"exit0"},3,{"cmd":1}]'), GOOD);
  for (const bad of DAMAGED) assert.deepEqual(storedChecks(bad), [], bad);
  assert.deepEqual(storedChecks(null), []);
  assert.deepEqual(storedChecks(undefined), []);
});

function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1','N-1',1,?)").run(c.now);
  s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES ('s1','p1','Payments','[\"src/pay/**\"]',0)").run();
  return { s, c, ctx };
}

/** Writes a value the columns' own checks would refuse, as an older or hand-edited database may hold it. */
function damage(db: any, sql: string, ...args: (string | number)[]) {
  db.exec('PRAGMA ignore_check_constraints = ON');
  try { db.prepare(sql).run(...args); } finally { db.exec('PRAGMA ignore_check_constraints = OFF'); }
}

const KINDS = ['build', 'checks', 'review', 'merge'] as const;

test('a damaged checks or files list builds every payload with no checks and does not throw', () => {
  const w = world();
  for (const bad of DAMAGED) {
    damage(w.s.db, 'UPDATE tasks SET checks=?, files=? WHERE id=?', bad, '{}', 'N-1');
    for (const kind of KINDS) {
      const p = (buildPayload(w.s.db, kind, 'N-1', 'a1') as any);
      assert.deepEqual(p.task.checks, [], `${kind} ${bad}`);
      assert.deepEqual(p.task.files, [], `${kind} ${bad}`);
    }
  }
});

test('a well-formed row gives exactly the checks it holds', () => {
  const w = world();
  w.s.db.prepare('UPDATE tasks SET checks=? WHERE id=?').run(JSON.stringify(GOOD), 'N-1');
  for (const kind of KINDS) assert.deepEqual((buildPayload(w.s.db, kind, 'N-1', 'a1') as any).task.checks, GOOD, kind);
});

test('the triage and split prompts survive damaged checks, files and area globs', () => {
  const w = world();
  addTask(w.s.db, 'N-2', 2, { stage: 'triage' });
  for (const bad of DAMAGED) {
    damage(w.s.db, "UPDATE tasks SET checks=?, files=? WHERE id IN ('N-1','N-2')", bad, bad);
    w.s.db.prepare("UPDATE sensitive_areas SET globs='{}'").run();
    assert.ok(buildTriagePrompt(w.s.db, 'N-2'), bad);
    assert.ok(buildSplitPrompt(w.s.db, 'N-1'), bad);
  }
});

test('the triage prompt and split prompt carry a well-formed checks list', () => {
  const w = world();
  addTask(w.s.db, 'N-2', 2, { stage: 'triage', checks: GOOD });
  assert.ok(buildTriagePrompt(w.s.db, 'N-2')!.includes('"cmd": "a"'));
  w.s.db.prepare('UPDATE tasks SET checks=? WHERE id=?').run(JSON.stringify(GOOD), 'N-1');
  assert.ok(buildSplitPrompt(w.s.db, 'N-1')!.includes('"cmd": "a"'));
});

test('applyTriage falls back to damaged stored lists without throwing, and refuses a "now" it cannot back', () => {
  const w = world();
  addTask(w.s.db, 'N-2', 2, { stage: 'triage' });
  w.s.db.prepare("UPDATE tasks SET checks='{}', files='\"x\"' WHERE id='N-2'").run();
  const r = applyTriage(w.ctx, 'N-2', { decision: 'now', size: 'S', risk: 'low', priority: 'high', priority_reason: 'It is first.', checks: [], files: [] });
  assert.equal(r.ok, false);
});

test('lastFailure ignores an unreadable checks result and an unreadable verdict', () => {
  const w = world();
  damage(w.s.db, "UPDATE attempts SET ended_at=?, outcome='failed', fail_tech='It failed.', review_verdict='not json' WHERE id='a1'", w.c.now);
  damage(w.s.db, "INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, created_at, result) VALUES ('j1','checks','N-1','a1','p1',?,'not json')", w.c.now);
  assert.equal(lastFailure(w.s.db, 'N-1'), 'It failed.');
});
