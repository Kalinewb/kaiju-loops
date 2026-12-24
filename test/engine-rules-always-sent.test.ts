// A rule made from the owner's feedback is sent to the team however many lessons came after it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { buildPayload, lessonsFor } from '../server/engine/payload.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };

function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(Date.now() + 1000); const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  seedProject(s.db, machine);
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',1)").run(machine);
  let n = 0;
  const lesson = (project: string | null, text: string, active = 1) => {
    const id = `l${++n}`;
    s.db.prepare("INSERT INTO lessons (id, project_id, text, source, active) VALUES (?,?,?,'feedback',?)").run(id, project, text, active);
    return id;
  };
  /** A lesson that bad feedback became: the feedback points to it. */
  const rule = (project: string | null, text: string, active = 1) => {
    const id = lesson(project, text, active);
    s.db.prepare("INSERT INTO feedback (id, polarity, about, text, outcome, outcome_ref, created_at) VALUES (?,'bad','task',?,'rule',?,1)").run(`f-${id}`, text, id);
    return id;
  };
  const ordinary = (count: number) => Array.from({ length: count }, (_, i) => lesson('p1', `lesson ${i + 1}`));
  const used = (id: string) => one<{ used: number }>(s.db, 'SELECT used FROM lessons WHERE id=?', id).used;
  const claim = () => { c.tick(1000); return claimWork(ctx, machine, slots)!; };
  return { ...s, ctx, machine, lesson, rule, ordinary, used, claim };
}

/** 'lesson 12' down to 'lesson 3': the 10 newest of 12. */
const NEWEST_10 = Array.from({ length: 10 }, (_, i) => `lesson ${12 - i}`);

test('(1) a rule followed by 12 newer lessons is in the build and review payloads, first, with the 10 newest others', (t) => {
  const w = world(t);
  w.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1','N-1',1,1)").run();
  w.rule('p1', 'Use my colours.');
  w.ordinary(12);
  for (const kind of ['build', 'review'] as const) {
    assert.deepEqual((buildPayload(w.db, kind, 'N-1', 'a1') as BuildPayload).lessons, ['Use my colours.', ...NEWEST_10]);
  }
});

test('(2) 12 rules are all sent, newest first, each cut to 300 characters, and empty ones are left out', (t) => {
  const w = world(t);
  w.rule(null, 'x'.repeat(500));
  for (let i = 1; i <= 12; i++) w.rule('p1', `rule ${i}`);
  w.rule('p1', '  ');
  assert.deepEqual(lessonsFor(w.db, 'p1'), [...Array.from({ length: 12 }, (_, i) => `rule ${12 - i}`), 'x'.repeat(300)]);
});

test('(3) a rule that is switched off or belongs to another project is not sent', (t) => {
  const w = world(t);
  w.rule('p1', 'switched off', 0); w.rule('p2', 'elsewhere'); w.rule('p1', 'mine');
  assert.deepEqual(lessonsFor(w.db, 'p1'), ['mine']);
});

test('(4) a claim that creates a build job counts a use for each lesson it sends, and for no other', (t) => {
  const w = world(t);
  const rule = w.rule('p1', 'Use my colours.');
  const others = w.ordinary(12);
  const build = w.claim();
  assert.equal(build.payload.kind, 'build');
  assert.equal(w.used(rule), 1);
  assert.deepEqual(others.map(w.used), [0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
});

test('(5) after Undo of the triage that made the rule, it is no longer sent', async (t) => {
  const w = world(t);
  await w.login();
  w.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  const sent = await w.call('POST', '/api/feedback', { verdict: 'bad', about: { kind: 'task', id: 'N-1' }, note: 'Always use my colours' });
  assert.equal(sent.status, 201);
  finishWork(w.ctx, w.machine, w.claim().id, {
    result: {
      outcome: 'ok',
      answer: { decision: 'never', size: 'S', risk: 'low', priority: 'medium', priority_reason: 'The owner asked for it.', checks: [], files: [], rule: 'Use my colours.' },
    },
  });
  w.ordinary(12);
  assert.equal(lessonsFor(w.db, 'p1')[0], 'Use my colours.');

  const change = one<{ id: string }>(w.db, "SELECT id FROM changes WHERE table_name='tasks' ORDER BY rowid DESC LIMIT 1").id;
  assert.equal((await w.call('POST', `/api/undo/${change}`)).status, 200);
  assert.deepEqual(lessonsFor(w.db, 'p1'), NEWEST_10);

  addTask(w.db, 'N-3', 3);
  w.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-2'").run();
  const build = w.claim();
  assert.equal(build.payload.kind, 'build');
  assert.deepEqual((build.payload as BuildPayload).lessons, NEWEST_10);
});
