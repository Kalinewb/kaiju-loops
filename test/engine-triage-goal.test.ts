// Triage names the goal a task serves (docs/ARCHITECTURE.md section 4): tasks.goal_id is set from the answer, only to a goal that may be set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { undo } from '../server/changes.ts';
import { applyTriage, buildTriagePrompt, triageWords } from '../server/engine/roles/pm.ts';
import { setup } from './helpers/server.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const ANSWER = {
  decision: 'now', size: 'M', risk: 'medium', priority: 'high',
  priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx'],
  goal: '',
};

function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("INSERT INTO projects (id, key, name, stage, check_config, created_at) SELECT 'p2', 'O', 'Other', stage, check_config, created_at FROM projects WHERE id='p1'").run();
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  const goal = (id: string, project: string | null, rank: number, title: string, state = 'open') =>
    s.db.prepare('INSERT INTO goals (id, project_id, rank, title, state, created_at) VALUES (?,?,?,?,?,1)').run(id, project, rank, title, state);
  goal('g1', 'p1', 1, 'A bar worth keeping');
  goal('g2', null, 2, 'Fewer surprises');
  goal('g3', 'p1', 0, 'Already done', 'done');
  goal('g4', 'p2', 0, 'Someone else\'s goal');
  goal('g5', 'p1', 3, 'Dropped goal', 'dropped');
  c.tick(5000);
  const goalOf = () => one<{ goal_id: string | null }>(s.db, "SELECT goal_id FROM tasks WHERE id='N-2'").goal_id;
  return { s, c, ctx, goalOf };
}

test('the prompt lists each open goal with its id and title, in rank order, and no done goal', (t) => {
  const w = world(); t.after(w.s.close);
  const line = buildTriagePrompt(w.s.db, 'N-2')!.split('\n').find((l) => l.startsWith('Goals, the most important first: '))!;
  assert.deepEqual(JSON.parse(line.slice('Goals, the most important first: '.length)), [
    { id: 'g1', title: 'A bar worth keeping' }, { id: 'g2', title: 'Fewer surprises' },
  ]);
});

test('a project goal sets goal_id and the task still becomes ready', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, goal: ' g1 ' });
  assert.ok(r.ok);
  assert.equal(r.stage, 'ready');
  assert.deepEqual(r.ignored, []);
  assert.equal(w.goalOf(), 'g1');
});

test('a global goal is accepted', (t) => {
  const w = world(); t.after(w.s.close);
  assert.ok(applyTriage(w.ctx, 'N-2', { ...ANSWER, goal: 'g2' }).ok);
  assert.equal(w.goalOf(), 'g2');
});

for (const [name, goal] of [['another project\'s goal', 'g4'], ['a done goal', 'g3'], ['a dropped goal', 'g5'], ['an id that does not exist', 'nope']]) {
  test(`${name} leaves goal_id as it was, applies the rest and reports it`, (t) => {
    const w = world(); t.after(w.s.close);
    w.s.db.prepare("UPDATE tasks SET goal_id='g1' WHERE id='N-2'").run();
    const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, goal });
    assert.ok(r.ok);
    assert.equal(r.stage, 'ready');
    assert.equal(w.goalOf(), 'g1');
    assert.deepEqual(r.ignored, ['goal']);
    assert.deepEqual(r.report, triageWords('triage_ignored', { detail: 'goal' }));
    assert.equal(one<any>(w.s.db, "SELECT priority FROM tasks WHERE id='N-2'").priority, 'high');
  });
}

test('an empty goal and a missing goal leave an existing goal_id alone', (t) => {
  for (const answer of [{ ...ANSWER, goal: '  ' }, (({ goal, ...rest }) => rest)(ANSWER)]) {
    const w = world();
    w.s.db.prepare("UPDATE tasks SET goal_id='g1' WHERE id='N-2'").run();
    const r = applyTriage(w.ctx, 'N-2', answer);
    assert.ok(r.ok);
    assert.deepEqual(r.ignored, []);
    assert.equal(w.goalOf(), 'g1');
    w.s.close();
  }
});

test('a goal that is not a text refuses the answer and writes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const tables = () => ['tasks', 'phases', 'events', 'changes'].map((n) => JSON.stringify(w.s.db.prepare(`SELECT * FROM ${n}`).all()));
  const before = tables();
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, goal: 7 });
  assert.equal(r.ok, false);
  assert.match((r as any).tech, /goal must be a text/);
  assert.deepEqual(tables(), before);
});

test('undoing the triage puts goal_id back', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, goal: 'g1' });
  assert.ok(r.ok);
  assert.equal(w.goalOf(), 'g1');
  undo(w.s.db, r.changeId);
  assert.equal(w.goalOf(), null);
});
