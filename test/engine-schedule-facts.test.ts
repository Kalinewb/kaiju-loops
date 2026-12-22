// The facts a schedule is judged by are counted from the database for one project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduleFacts } from '../server/engine/schedule-facts.ts';
import { scheduleDue } from '../shared/schedule.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 1_000_000;
const LAST = T0 + 1000;

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(m.machine_id, T0);
  return s;
}
let n = 0;
const event = (db: ReturnType<typeof world>['db'], project: string, kind: string, at: number) =>
  db.prepare("INSERT INTO events (id, at, project_id, actor_kind, kind) VALUES (?,?,?,'system',?)").run(`e${++n}`, at, project, kind);
const idea = (db: ReturnType<typeof world>['db'], project: string, state: string) =>
  db.prepare('INSERT INTO ideas (id, project_id, text, state, created_at) VALUES (?,?,?,?,?)').run(`i${++n}`, project, 'An idea', state, T0);

test('with nothing stored every count is 0 and now and lastRunAt come back as given', (t) => {
  const s = world(); t.after(s.close);
  assert.deepEqual(scheduleFacts(s.db, 'p1', NOW, LAST), { now: NOW, lastRunAt: LAST, changesSince: 0, mergesSince: 0, readyTasks: 0, openIdeas: 0 });
  assert.equal(scheduleFacts(s.db, 'p1', NOW, null).lastRunAt, null);
});

test('only tasks merged after the last run count, and all of them when the person never ran', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2, { stage: 'merged' }); addTask(s.db, 'N-3', 3, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-2'").run(LAST - 10);
  s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-3'").run(LAST + 10);
  assert.equal(scheduleFacts(s.db, 'p1', NOW, LAST).mergesSince, 1);
  assert.equal(scheduleFacts(s.db, 'p1', NOW, null).mergesSince, 2);
});

test('merged and reverted events after the last run are changes; other events and older ones are not', (t) => {
  const s = world(); t.after(s.close);
  event(s.db, 'p1', 'merged', LAST + 1); event(s.db, 'p1', 'reverted', LAST + 2);
  event(s.db, 'p1', 'moved', LAST + 3); event(s.db, 'p1', 'assigned', LAST + 4);
  event(s.db, 'p1', 'merged', LAST); event(s.db, 'p1', 'reverted', LAST - 5);
  assert.equal(scheduleFacts(s.db, 'p1', NOW, LAST).changesSince, 2);
  assert.equal(scheduleFacts(s.db, 'p1', NOW, null).changesSince, 4);
});

test('only ready tasks are the queue', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2, { stage: 'ready' }); addTask(s.db, 'N-3', 3, { stage: 'building' }); addTask(s.db, 'N-4', 4, { stage: 'merged' });
  assert.equal(scheduleFacts(s.db, 'p1', NOW, null).readyTasks, 1);
});

test('new and shaping ideas are open; shaped and dropped are not', (t) => {
  const s = world(); t.after(s.close);
  for (const st of ['new', 'shaping', 'shaped', 'dropped']) idea(s.db, 'p1', st);
  assert.equal(scheduleFacts(s.db, 'p1', NOW, null).openIdeas, 2);
});

test('rows of another project are never counted', (t) => {
  const s = world(); t.after(s.close);
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, merged_at, checks, created_at, updated_at) VALUES ('O-1','p2',1,'Other','ready',?,?,?,?,?)").run(T0, NOW, '[{"cmd":"true","expect":"exit0"}]', T0, T0);
  event(s.db, 'p2', 'merged', NOW); idea(s.db, 'p2', 'new');
  assert.deepEqual(scheduleFacts(s.db, 'p1', NOW, null), { now: NOW, lastRunAt: null, changesSince: 0, mergesSince: 0, readyTasks: 0, openIdeas: 0 });
});

test('a person who runs every 2 merges is due after two merges, not after one', (t) => {
  const s = world(); t.after(s.close);
  const person = { runs: 'every_n_merges' as const, runs_arg: 2 };
  addTask(s.db, 'N-2', 2, { stage: 'merged' }); addTask(s.db, 'N-3', 3, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-2'").run(LAST + 10);
  assert.equal(scheduleDue(person, scheduleFacts(s.db, 'p1', NOW, LAST)), false);
  s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-3'").run(LAST + 20);
  assert.equal(scheduleDue(person, scheduleFacts(s.db, 'p1', NOW, LAST)), true);
});
