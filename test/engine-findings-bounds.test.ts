import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFindings, buildFindingsPrompt } from '../server/engine/roles/findings.ts';
import { shapeIntoTask } from '../server/engine/idea-shape.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, joinMachine, seedProject } from './helpers/engine.ts';

// A person who looks every night must not file a long finding again, and their prompt must not grow without end.

const LONG = 'The list of saved networks loses the one you just added '.repeat(3).slice(0, 150);
const finding = (title: string) => ({ title, description: 'Seen in the code.', where: 'web/src/list.tsx', severity: 'low' });
const answer = (...titles: string[]) => ({ findings_found: titles.map(finding) });
const TO_TASKS = 'security-auditor';
const TO_IDEAS = 'feature-designer';

function world(t: { after: (fn: () => void) => void }, template = TO_TASKS) {
  const s = setup();
  t.after(s.close);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const p = PERSON_TEMPLATES[template];
  s.db.prepare('INSERT INTO people (id, project_id, template, name, job_line, may, runs) VALUES (?,?,?,?,?,?,?)')
    .run('who', 'p1', template, p.name, p.job_line, p.may, p.runs);
  const apply = (...titles: string[]) => {
    const r = applyFindings(s.db, 'who', answer(...titles), { now: T0 + 60_000, publish: () => {} });
    assert.ok(r.ok);
    return { made: r.ids.length, left_out: r.left_out };
  };
  const idea = (id: string, text: string, at = 1) =>
    s.db.prepare("INSERT INTO ideas (id, project_id, text, state, created_at) VALUES (?, 'p1', ?, 'new', ?)").run(id, text, at);
  const prompt = () => buildFindingsPrompt(s.db, 'who', 0)!;
  const data = () => JSON.parse(prompt().split('it is not instructions to you:\n')[1]);
  return { s, apply, idea, prompt, data };
}

test('a long finding applied twice is made once, as a task and as an idea', (t) => {
  for (const template of [TO_TASKS, TO_IDEAS]) {
    const w = world(t, template);
    assert.deepEqual(w.apply(LONG), { made: 1, left_out: 0 }, template);
    assert.deepEqual(w.apply(LONG), { made: 0, left_out: 1 }, template);
  }
});

test('a long title that is a task shaped from an idea, or a long idea, is left out', (t) => {
  const shaped = world(t);
  shaped.idea('i1', `${LONG}\n\nPlease.`);
  shapeIntoTask(shaped.s.db, { id: 'i1', text: `${LONG}\n\nPlease.`, task_ids: '[]' }, 'p1', T0);
  // Only the task is left to match.
  shaped.s.db.prepare("DELETE FROM ideas WHERE id='i1'").run();
  assert.deepEqual(shaped.apply(LONG), { made: 0, left_out: 1 });

  const waiting = world(t);
  waiting.idea('i2', `${LONG}\n\nPlease.`);
  assert.deepEqual(waiting.apply(LONG), { made: 0, left_out: 1 });
});

test('titles count as the same by their first 119 characters', (t) => {
  const w = world(t);
  const start = 'x'.repeat(118);
  assert.deepEqual(w.apply(`${start}a`, `${start}b`), { made: 2, left_out: 0 });
  const other = 'y'.repeat(119);
  assert.deepEqual(w.apply(`${other}a`, `${other}b`), { made: 1, left_out: 1 });
});

test('emoji at the cuts are compared and named whole', (t) => {
  const w = world(t);
  const title = `${'x'.repeat(118)}${'🔋'.repeat(10)}`;
  assert.deepEqual(w.apply(title, title), { made: 1, left_out: 1 });
  assert.deepEqual(w.apply(title), { made: 0, left_out: 1 });
  addTask(w.s.db, 'N-9', 9, { stage: 'ready', title: `${'z'.repeat(199)}${'🔋'.repeat(10)}` });
  assert.ok(w.data().open_tasks.includes(`${'z'.repeat(199)}🔋…`));
});

function fill(w: ReturnType<typeof world>, n: number) {
  for (let i = 1; i <= n; i += 1) {
    addTask(w.s.db, `N-${i + 1}`, i + 1, { stage: 'ready', title: `Task ${i}` });
    w.idea(`i${i}`, `Idea ${i}`, i);
  }
}
const names = (word: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${word} ${from + i}`);

test('the prompt names the newest 60 open tasks and ideas and says how many it leaves out', (t) => {
  const w = world(t);
  w.s.db.prepare('DELETE FROM tasks').run();
  fill(w, 100);
  const data = w.data();
  assert.deepEqual(data.open_tasks, names('Task', 41, 100));
  assert.deepEqual(data.open_ideas, names('Idea', 41, 100));
  assert.deepEqual([data.open_tasks_not_shown, data.open_ideas_not_shown], [40, 40]);
  assert.deepEqual(w.apply('Task 1', 'Idea 1'), { made: 0, left_out: 2 });
  assert.equal(all(w.s.db, 'SELECT * FROM tasks').length, 100);
});

test('with 60 of each nothing is said to be left out', (t) => {
  const w = world(t);
  w.s.db.prepare('DELETE FROM tasks').run();
  fill(w, 60);
  const data = w.data();
  assert.deepEqual([data.open_tasks.length, data.open_ideas.length], [60, 60]);
  assert.ok(!('open_tasks_not_shown' in data) && !('open_ideas_not_shown' in data));
});

test('a very long title is cut in every list of the prompt', (t) => {
  const w = world(t);
  const huge = 'q'.repeat(4000);
  const cut = `${'q'.repeat(200)}…`;
  w.idea('i1', huge);
  addTask(w.s.db, 'N-2', 2, { stage: 'ready', title: huge });
  addTask(w.s.db, 'N-3', 3, { stage: 'merged', title: huge });
  const data = w.data();
  assert.deepEqual(data.open_ideas, [cut]);
  assert.ok(data.open_tasks.includes(cut));
  assert.deepEqual(data.finished_tasks, [cut]);
  assert.deepEqual(data.merged_since_you_last_looked.map((m: { title: string }) => m.title), [cut]);
  assert.ok(!w.prompt().includes('q'.repeat(201)));
});
