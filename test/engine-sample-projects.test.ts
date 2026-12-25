// Sample data: three made-up projects, and one step that removes them and everything that was added to them.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { openDb } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { areasAreUntouched } from '../server/engine/areas-default.ts';
import { rulesAreUntouched } from '../server/engine/rules-default.ts';
import { teamIsUntouched } from '../server/engine/team.ts';
import { addSampleProjects, readSampleMarker, removeSampleData, sampleIsPresent } from '../server/engine/sample-projects.ts';
import { DEFAULT_RULES } from '../shared/assign.ts';
import { BUILTIN_PRESETS } from '../shared/presets.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { T0, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

function open(): DatabaseSync {
  const db = openDb(':memory:');
  seedPresets(db);
  return db;
}

const tables = (db: DatabaseSync) => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
const counts = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, one<{ n: number }>(db, `SELECT count(*) AS n FROM "${t}"`).n]));
/** Every row of every table, to see that nothing at all changed. */
const dump = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, all(db, `SELECT * FROM "${t}"`).map((r) => JSON.stringify(r)).sort()]));

function insert(db: DatabaseSync, table: string, row: Record<string, SQLInputValue>): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(row));
}

/** One row in every table of a project's work, the way later work would add them. */
function addWork(db: DatabaseSync, project: string, machine: string, provider: string): void {
  const id = (name: string) => `${project}-${name}`;
  insert(db, 'sensitive_areas', { id: id('area'), project_id: project, name: 'payments' });
  insert(db, 'people', { id: id('person'), project_id: project, template: 'engineer', name: 'Engineer', provider_id: provider });
  insert(db, 'assign_rules', { id: id('rule'), project_id: project, person_id: id('person') });
  insert(db, 'goals', { id: id('goal'), project_id: project, title: 'A goal', created_at: T0 });
  insert(db, 'ideas', { id: id('idea'), project_id: project, text: 'An idea', created_at: T0 });
  for (const [name, seq] of [['task', 101], ['other', 102]] as const) {
    insert(db, 'tasks', { id: id(name), project_id: project, seq, title: 'A task', stage_since: T0, goal_id: id('goal'), assignee_person_id: id('person'), created_at: T0, updated_at: T0 });
  }
  insert(db, 'tasks', { id: id('part'), project_id: project, seq: 103, title: 'A part', stage_since: T0, parent_id: id('task'), created_at: T0, updated_at: T0 });
  insert(db, 'task_deps', { task_id: id('other'), dep_id: id('task') });
  insert(db, 'attempts', { id: id('attempt'), task_id: id('task'), n: 1, machine_id: machine, person_id: id('person'), provider_id: provider, started_at: T0 });
  insert(db, 'jobs', { id: id('job'), kind: 'build', task_id: id('task'), attempt_id: id('attempt'), project_id: project, machine_id: machine, created_at: T0 });
  insert(db, 'phases', { id: id('phase'), task_id: id('task'), attempt_id: id('attempt'), project_id: project, phase: 'building', started_at: T0 });
  insert(db, 'events', { id: id('event'), at: T0, project_id: project, task_id: id('task'), actor_kind: 'system', kind: 'moved' });
  insert(db, 'events', { id: id('task-event'), at: T0, task_id: id('task'), actor_kind: 'system', kind: 'moved' });
  insert(db, 'model_runs', { id: id('run'), job_id: id('job'), attempt_id: id('attempt'), task_id: id('task'), project_id: project, person_id: id('person'), role: 'build', provider_id: provider, started_at: T0 });
  insert(db, 'model_runs', { id: id('task-run'), task_id: id('task'), role: 'triage', provider_id: provider, started_at: T0 });
  insert(db, 'batches', { id: id('batch'), project_id: project, sha: 'abc', started_at: T0, culprit_task_id: id('task') });
  insert(db, 'check_runs', { id: id('job-check'), job_id: id('job'), layer: 'own', cmd: 'true' });
  insert(db, 'check_runs', { id: id('attempt-check'), attempt_id: id('attempt'), layer: 'own', cmd: 'true' });
  insert(db, 'check_runs', { id: id('batch-check'), batch_id: id('batch'), layer: 'full', cmd: 'true' });
  insert(db, 'questions', { id: id('question'), project_id: project, task_id: id('task'), kind: 'question', created_at: T0 });
  insert(db, 'feedback', { id: id('feedback'), polarity: 'good', about: 'task', task_id: id('task'), created_at: T0 });
  insert(db, 'lessons', { id: id('lesson'), project_id: project, text: 'A lesson', source: 'learned' });
  insert(db, 'plan_items', { id: id('item'), project_id: project, kind: 'promise', text: 'A promise', asked_by: 'owner', rank: 1, created_at: T0 });
  insert(db, 'task_plan_items', { task_id: id('task'), plan_item_id: id('item') });
  insert(db, 'changes', { id: id('change'), at: T0, actor: 'owner', via: 'login', table_name: 'tasks', row_id: id('task') });
}

/** What belongs to a machine or a provider and to no project. */
function addMachineWork(db: DatabaseSync, machine: string, provider: string): void {
  insert(db, 'machine_providers', { machine_id: machine, provider_id: provider });
  insert(db, 'api_tokens', { id: `${machine}-token`, name: 'runner', token_hash: `${machine}-hash`, created_at: T0, scope: 'runner', machine_id: machine });
  insert(db, 'limit_samples', { provider_id: provider, window: 'week', used_pct: 40, at: T0 });
  insert(db, 'model_runs', { id: `${provider}-run`, role: 'plain', provider_id: provider, started_at: T0 });
  insert(db, 'settings', { key: `provider_edits:${machine}:claude-code`, value: '1' });
}

/** A sample provider, listed in the marker the way the task that adds one has to. */
function addSampleProvider(db: DatabaseSync): void {
  insert(db, 'providers', { id: 'sample-provider', kind: 'claude-code', name: 'Sample provider', created_at: T0 });
  const marker = { ...readSampleMarker(db)!, providers: ['sample-provider'] };
  db.prepare("UPDATE settings SET value=? WHERE key='sample_data'").run(JSON.stringify(marker));
}

/** A project of the owner with its own machine and provider and a row everywhere. */
function addOwnProject(db: DatabaseSync): string {
  const { machine_id } = joinMachine(db);
  insert(db, 'providers', { id: 'mine', kind: 'claude-code', name: 'Claude', created_at: T0 });
  seedProject(db, machine_id);
  addWork(db, 'p1', machine_id, 'mine');
  addMachineWork(db, machine_id, 'mine');
  return machine_id;
}

test('filling gives three projects, each with the people, areas, rules and goals of a finished setup, and the marker', () => {
  const db = open();
  assert.equal(sampleIsPresent(db), false);
  assert.equal(addSampleProjects(db, T0).added, true);
  assert.equal(sampleIsPresent(db), true);

  assert.deepEqual({ ...one<object>(db, "SELECT name, state FROM machines WHERE id='sample-machine'") }, { name: 'Sample machine', state: 'ready' });
  const projects = all<Record<string, string>>(db, `SELECT p.id, p.name, p.stage, p.setup_state, p.main_branch, p.machine_id, p.key, l.preset_id, l.state
    FROM projects p JOIN loops l ON l.id=p.id ORDER BY p.created_at DESC`);
  assert.deepEqual(projects.map((p) => [p.name, p.stage, p.preset_id, p.state]), [
    ['Northwind Shop', 'development', 'product-team', 'running'],
    ['Ledger API', 'maintained', 'maintenance-team', 'stopped'],
    ['Pocket Notes', 'prototype', 'prototype-crew', 'running'],
  ]);
  assert.equal(new Set(projects.map((p) => p.key)).size, 3);
  for (const p of projects) {
    assert.ok(p.id.startsWith('sample-'));
    assert.deepEqual([p.setup_state, p.main_branch, p.machine_id], ['ready', 'main', 'sample-machine']);
    const preset = BUILTIN_PRESETS.find((b) => b.id === p.preset_id)!;
    const people = all<{ template: string; count: number }>(db, 'SELECT template, count FROM people WHERE project_id=? ORDER BY sort', p.id);
    assert.deepEqual(people.map((m) => ({ ...m })), preset.people);
    assert.equal(teamIsUntouched(db, p.id), true);
    assert.equal(areasAreUntouched(db, p.id), true);
    assert.equal(rulesAreUntouched(db, p.id), true);
    assert.equal(one<{ n: number }>(db, 'SELECT count(*) AS n FROM assign_rules WHERE project_id=?', p.id).n, DEFAULT_RULES.length);
    assert.equal(one<{ n: number }>(db, 'SELECT count(*) AS n FROM goals WHERE project_id=?', p.id).n, 2);
    assert.equal(one<{ engineers_max: number }>(db, 'SELECT engineers_max FROM loops WHERE project_id=?', p.id).engineers_max,
      preset.people.find((m) => m.template === 'engineer')!.count);
  }
  assert.deepEqual(readSampleMarker(db), {
    projects: projects.map((p) => p.id), machines: ['sample-machine'], providers: [], live: projects[2].id,
  });
});

test('filling twice adds nothing and says so', () => {
  const db = open();
  const first = addSampleProjects(db, T0);
  const before = dump(db);
  assert.deepEqual(addSampleProjects(db, T0 + 1000), { added: false, marker: first.marker });
  assert.deepEqual(dump(db), before);
});

test('a project of the owner that already has a sample key keeps it, and the sample takes another', () => {
  const db = open();
  insert(db, 'projects', { id: 'own', key: 'NS', name: 'Night shift', created_at: T0 });
  addSampleProjects(db, T0);
  assert.equal(one<{ key: string }>(db, "SELECT key FROM projects WHERE id='own'").key, 'NS');
  assert.equal(one<{ key: string }>(db, "SELECT key FROM projects WHERE id='sample-northwind-shop'").key, 'NS2');
});

test('removing brings every table back to what it was, and leaves the owner\'s project exactly as it was', () => {
  const db = open();
  addOwnProject(db);
  const before = dump(db), size = counts(db);
  addSampleProjects(db, T0);
  addSampleProvider(db);
  for (const project of readSampleMarker(db)!.projects) addWork(db, project, 'sample-machine', 'sample-provider');
  addMachineWork(db, 'sample-machine', 'sample-provider');

  // Every table that refers to a project, a task or an attempt, read from the schema, has sample rows to remove.
  const referring = tables(db).filter((t) => all<{ table: string }>(db, 'SELECT "table" FROM pragma_foreign_key_list(?)', t)
    .some((f) => ['projects', 'tasks', 'attempts'].includes(f.table)));
  assert.ok(referring.length >= 18, `only ${referring.length} tables found: the look at the schema is broken`);
  const filled = counts(db);
  assert.deepEqual(referring.filter((t) => filled[t] <= size[t]), [], 'add a row for these tables in addWork');

  assert.equal(removeSampleData(db), true);
  assert.deepEqual(counts(db), size);
  assert.deepEqual(dump(db), before);
  assert.equal(sampleIsPresent(db), false);
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});

test('the owner\'s rows that point at the sample machine or provider are kept and only lose the pointer', () => {
  const db = open();
  addOwnProject(db);
  addSampleProjects(db, T0);
  addSampleProvider(db);
  const size = counts(db);
  db.exec("UPDATE projects SET machine_id='sample-machine' WHERE id='p1'");
  db.exec("UPDATE attempts SET machine_id='sample-machine', provider_id='sample-provider' WHERE id='p1-attempt'");
  db.exec("UPDATE jobs SET machine_id='sample-machine' WHERE id='p1-job'");
  db.exec("UPDATE people SET provider_id='sample-provider' WHERE id='p1-person'");
  db.exec("UPDATE model_runs SET provider_id='sample-provider' WHERE id='p1-run'");

  assert.equal(removeSampleData(db), true);
  assert.equal(one<{ machine_id: null }>(db, "SELECT machine_id FROM projects WHERE id='p1'").machine_id, null);
  assert.deepEqual({ ...one<object>(db, "SELECT machine_id, provider_id FROM attempts WHERE id='p1-attempt'") }, { machine_id: null, provider_id: null });
  assert.equal(one<{ machine_id: null }>(db, "SELECT machine_id FROM jobs WHERE id='p1-job'").machine_id, null);
  assert.equal(one<{ provider_id: null }>(db, "SELECT provider_id FROM people WHERE id='p1-person'").provider_id, null);
  assert.equal(one<{ provider_id: null }>(db, "SELECT provider_id FROM model_runs WHERE id='p1-run'").provider_id, null);
  for (const t of ['attempts', 'jobs', 'model_runs', 'check_runs', 'tasks']) assert.equal(counts(db)[t], size[t], t);
  assert.deepEqual(all<{ id: string }>(db, 'SELECT id FROM projects').map((p) => p.id), ['p1']);
});

test('an undo line about goals of the owner and of a sample is kept', () => {
  const db = open();
  addOwnProject(db);
  addSampleProjects(db, T0);
  const line = { at: T0, actor: 'owner', via: 'login', table_name: 'goal_order' };
  insert(db, 'changes', { ...line, id: 'mixed', row_id: 'p1-goal,sample-ledger-api-goal-1' });
  insert(db, 'changes', { ...line, id: 'sample-only', row_id: 'sample-ledger-api-goal-1,sample-ledger-api-goal-2' });
  removeSampleData(db);
  assert.deepEqual(all<{ id: string }>(db, "SELECT id FROM changes WHERE table_name='goal_order'").map((c) => c.id), ['mixed']);
});

test('the undo lines the app itself writes about sample data all go, also about rows removed before; the owner\'s stay', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const { db } = s;
  const lines = () => all<{ id: string }>(db, 'SELECT id FROM changes ORDER BY id').map((c) => c.id);
  const done = async (method: string, path: string, body?: unknown) => {
    const r = await s.call(method, path, body);
    assert.ok(r.status < 300, `${method} ${path}: ${JSON.stringify(r.json)}`);
    return (r.json.changeId ?? r.headers.get('x-change-id')) as string;
  };
  const undone = (changeId: string) => done('POST', `/api/undo/${changeId}`);

  // The owner's own lines: a goal, an idea with no project, and feedback that was taken back again.
  await done('POST', '/api/goals', { title: 'A goal of mine' });
  await done('POST', '/api/ideas', { text: 'An idea of mine' });
  const idea = one<{ id: string }>(db, 'SELECT id FROM ideas').id;
  await undone(await done('POST', '/api/feedback', { verdict: 'good', about: { kind: 'screen', name: 'Now' } }));
  const own = lines();

  addSampleProjects(db, T0);
  const project = 'sample-ledger-api';
  const first = (table: string) => one<{ id: string }>(db, `SELECT id FROM ${table} WHERE project_id=? ORDER BY sort LIMIT 1`, project).id;
  // Rows removed before the sample data is: an area, a rule that was also moved, a goal, an idea, and two notes.
  await done('DELETE', `/api/areas/${first('sensitive_areas')}`);
  const rule = first('assign_rules');
  await done('POST', `/api/rules/${rule}/move`, { to: 2 });
  await done('DELETE', `/api/rules/${rule}`);
  await undone(await done('POST', '/api/goals', { title: 'Taken back', project }));
  await undone(await done('POST', '/api/ideas', { text: 'Taken back', project }));
  insert(db, 'tasks', { id: 'LA-1', project_id: project, seq: 1, title: 'A task', stage: 'held', stage_since: T0, created_at: T0, updated_at: T0,
    checks: JSON.stringify([{ cmd: 'true', expect: 'exit0' }]) });
  await undone(await done('POST', '/api/feedback', { verdict: 'good', about: { kind: 'task', id: 'LA-1' } }));
  await undone(await done('POST', '/api/feedback', { verdict: 'bad', about: { kind: 'task', id: 'LA-1' } }));
  // An answer that moves a held task and ends its attempt is recorded under `question/task/attempt`.
  insert(db, 'attempts', { id: 'sample-attempt', task_id: 'LA-1', n: 1, started_at: T0 });
  insert(db, 'questions', { id: 'sample-question', project_id: project, task_id: 'LA-1', kind: 'question', created_at: T0,
    choices: JSON.stringify([{ label: 'Try again', action: 'retry', primary: true }]) });
  await done('POST', '/api/questions/sample-question/answer', { choice: 'Try again' });
  assert.equal(one<{ row_id: string }>(db, "SELECT row_id FROM changes WHERE table_name='questions'").row_id, 'sample-question/LA-1/sample-attempt');
  // The owner's idea made into a task of a sample project, moved to the top, and both taken back: the task is gone again.
  const shaped = await done('POST', `/api/ideas/${idea}/shape`, { project });
  const made = one<Record<string, SQLInputValue>>(db, "SELECT * FROM tasks WHERE source='idea'");
  const task = made.id as string;
  db.prepare("UPDATE tasks SET stage='ready', checks=(SELECT checks FROM tasks WHERE id='LA-1') WHERE id=?").run(task);
  db.prepare("UPDATE tasks SET queue_pin=5 WHERE id='LA-1'").run();
  const top = await done('POST', `/api/tasks/${task}/top`, {});
  await undone(top);
  // Back to exactly what making the task recorded, so that it can be undone.
  db.prepare('UPDATE tasks SET stage=?, checks=?, queue_pin=?, updated_at=? WHERE id=?')
    .run(made.stage, made.checks, made.queue_pin, made.updated_at, task);
  await undone(shaped);
  assert.equal(all(db, 'SELECT 1 FROM tasks WHERE id=?', task).length, 0);
  assert.ok(lines().length > own.length + 15);

  assert.equal(removeSampleData(db), true);
  assert.deepEqual(lines(), own);
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
});

const SHAPED = { decision: 'now', size: 'S', risk: 'low', priority: 'medium', priority_reason: 'It is small.', checks: [{ cmd: 'true', expect: 'exit0' }], files: ['a.ts'] };
const NEVER = { ...SHAPED, decision: 'never' };
for (const [made, answer, state] of [
  ['is still waiting there', null, 'shaping'],
  ['was shaped there', SHAPED, 'shaped'],
  ['was dropped there', NEVER, 'dropped'],
] as const) {
  test(`an idea of the owner that was sent to a sample project and ${made} is new again, and can be shaped or dropped`, async (t) => {
    const s = setup(); t.after(s.close);
    await s.login();
    const { db } = s;
    seedPresets(db); // as the server does when it starts
    const c = clock();
    const done = async (path: string, body: unknown = {}) => {
      const r = await s.call('POST', path, body);
      assert.ok(r.status < 300, `${path}: ${JSON.stringify(r.json)}`);
      return r;
    };
    const { machine_id } = joinMachine(db);
    seedProject(db, machine_id);
    await done('/api/ideas', { text: 'An idea of mine' });
    const { id } = one<{ id: string }>(db, 'SELECT id FROM ideas');
    // Dropped and taken back: a line of the owner that has nothing to do with the sample.
    const dropped = await done(`/api/ideas/${id}/drop`);
    await done(`/api/undo/${dropped.json.changeId}`);
    const before = dump(db);

    addSampleProjects(db, c.now);
    await done(`/api/ideas/${id}/shape`, { project: 'sample-pocket-notes' });
    if (answer) {
      const ctx = makeCtx(db, c);
      const job = claimWork(ctx, 'sample-machine', { free_engineer_slots: 1, free_test_slots: 1 });
      assert.ok(job, 'the sample machine was given the idea to shape');
      finishWork(ctx, 'sample-machine', job.id, { result: { outcome: 'ok', answer } });
    }
    assert.equal(one<{ state: string }>(db, 'SELECT state FROM ideas').state, state);

    assert.equal(removeSampleData(db), true);
    assert.deepEqual(dump(db), before);
    const shown = (await s.call('GET', '/api/plan')).json.ideas as { id: string; state: string; status: unknown }[];
    assert.deepEqual(shown.map((i) => [i.id, i.state, i.status]), [[id, 'new', null]]);
    const again = await done(`/api/ideas/${id}/shape`, { project: 'p1' });
    await done(`/api/undo/${again.json.changeId}`);
    await done(`/api/ideas/${id}/drop`);
  });
}

test('an idea keeps the tasks it has in a project of the owner and stays as it was', () => {
  const db = open();
  addOwnProject(db);
  addSampleProjects(db, T0);
  insert(db, 'tasks', { id: 'NS-1', project_id: 'sample-northwind-shop', seq: 1, title: 'A task', stage_since: T0, created_at: T0, updated_at: T0 });
  insert(db, 'ideas', { id: 'both', text: 'An idea', state: 'shaping', task_ids: '["p1-task","NS-1"]', created_at: T0 });
  insert(db, 'ideas', { id: 'own', text: 'An idea', state: 'shaped', task_ids: '["p1-other"]', created_at: T0 });
  removeSampleData(db);
  assert.deepEqual(all(db, "SELECT id, state, task_ids FROM ideas WHERE id IN ('both','own') ORDER BY id").map((i) => ({ ...i as object })), [
    { id: 'both', state: 'shaping', task_ids: '["p1-task"]' },
    { id: 'own', state: 'shaped', task_ids: '["p1-other"]' },
  ]);
});

test('with no sample data, removing changes nothing', () => {
  const db = open();
  addOwnProject(db);
  const before = dump(db);
  assert.equal(removeSampleData(db), false);
  assert.deepEqual(dump(db), before);
});

test('a fill or a removal that fails part way leaves everything as it was', () => {
  const db = open();
  const empty = dump(db);
  db.exec("CREATE TRIGGER stop_fill BEFORE INSERT ON goals BEGIN SELECT RAISE(ABORT, 'stop'); END");
  assert.throws(() => addSampleProjects(db, T0), /stop/);
  assert.deepEqual(dump(db), empty);

  db.exec('DROP TRIGGER stop_fill');
  addSampleProjects(db, T0);
  const filled = dump(db);
  db.exec("CREATE TRIGGER stop_removal BEFORE DELETE ON settings BEGIN SELECT RAISE(ABORT, 'stop'); END");
  assert.throws(() => removeSampleData(db), /stop/);
  assert.deepEqual(dump(db), filled);
});
