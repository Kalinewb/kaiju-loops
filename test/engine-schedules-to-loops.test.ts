// Schema version 14 and what goes with it: a person has no schedule of their own. Those who looked around on one are moved
// into checking loops that take over the rule, and a new team or a change of preset puts them there the same way.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import { Auth, LoginLimiter } from '../server/auth.ts';
import { safetyCopy, listSafetyCopies } from '../server/backup.ts';
import { record, undo } from '../server/changes.ts';
import { dailyCopies } from '../server/daily-copies.ts';
import { migrate, openData, openDb } from '../server/db.ts';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { dueLookers } from '../server/engine/look-job.ts';
import { applyFindings } from '../server/engine/roles/findings.ts';
import { addSampleProjects, removeSampleData } from '../server/engine/sample-projects.ts';
import { seedPresets } from '../server/presets-seed.ts';
import '../server/routes/people.ts';
import { Hub } from '../server/stream.ts';
import { BUILTIN_PRESETS, PERSON_TEMPLATES } from '../shared/presets.ts';
import { validateChange } from '../shared/setup-schema.ts';
import { words } from '../shared/words.ts';
import { T0, all, clock, joinMachine, makeCtx, one } from './helpers/engine.ts';
import { PASSWORD, setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The columns of a person that an Undo line holds. */
const PERSON = 'project_id, loop_id, sort, template, job_line, instructions, name, count, may, runs, runs_arg, working, model_tier, provider_id, model_id, effort, spend_share';

interface Who { template?: string; may?: string; runs?: string; arg?: number | null; loop?: string | null; working?: number; project?: string }

const addProject = (db: DatabaseSync, id: string, key: string, loop: Record<string, string | number | null> = {}) => {
  db.prepare("INSERT INTO projects (id, key, name, machine_id, setup_state, created_at) VALUES (?,?,?,'m1','ready',1)").run(id, key, key);
  const row = { project_id: id, state: 'running', started_at: T0, ...loop };
  db.prepare(`INSERT INTO loops (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
};

const addPerson = (db: DatabaseSync, id: string, o: Who = {}) => {
  const t = PERSON_TEMPLATES[o.template ?? 'polish-auditor']!;
  db.prepare(`INSERT INTO people (id, project_id, loop_id, template, name, may, runs, runs_arg, working, sort)
    VALUES (?,?,?,?,?,?,?,?,?,(SELECT count(*) FROM people))`)
    .run(id, o.project ?? 'p1', o.loop ?? null, o.template ?? 'polish-auditor', id, o.may ?? 'tasks', o.runs ?? 'daily', o.arg ?? null, o.working ?? 1);
};

/** Data as it was before the upgrade (schema 13), with one machine. `upgrade` brings it to the latest. */
function old(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, 13);
  db.exec("INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready')");
  return { db, upgrade: () => migrate(db) };
}

/** The checking loops of a project, in their order, each with its rule and the ids of its people. */
const checkLoops = (db: DatabaseSync, project = 'p1') =>
  all<{ id: string; name: string; wakes: string; wakes_arg: number | null; of_team: number; state: string }>(db,
    "SELECT * FROM loops WHERE project_id=? AND job='check' ORDER BY sort, id", project)
    .map((l) => ({
      name: l.name, wakes: l.wakes, arg: l.wakes_arg, of_team: l.of_team, state: l.state,
      people: all<{ id: string }>(db, 'SELECT id FROM people WHERE loop_id=? ORDER BY sort, id', l.id).map((p) => p.id),
    }));

const due = (db: DatabaseSync, now: number) => dueLookers(db, 'p1', now).map((p) => p.id).sort();

/** A look of this person that was answered at `at` and made one thing. */
function looked(db: DatabaseSync, person: string, at: number) {
  const id = createJob(db, { kind: 'role', projectId: 'p1', machineId: 'm1', payload: { kind: 'role', role_name: 'look', person_id: person } }, at);
  db.prepare("UPDATE jobs SET state='done', ended_at=?, result=? WHERE id=?").run(at, JSON.stringify({ outcome: 'ok', found: 1 }), id);
}

let merges = 0;
function merge(db: DatabaseSync, at: number) {
  const n = ++merges;
  db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, merged_at, checks, created_at, updated_at) VALUES (?,'p1',?,'T','merged',?,?,'[\"x\"]',?,?)")
    .run(`M-${n}`, n + 100, at, at, at, at);
  db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, data) VALUES (?,?,'p1',?,'system','merged','m','m','m','{}')")
    .run(`e-${n}`, at, `M-${n}`);
}

test('people with two different schedules give two loops with the right rule and people', (t) => {
  const { db, upgrade } = old(t);
  addProject(db, 'p1', 'N');
  addPerson(db, 'eng', { template: 'engineer', may: 'code', runs: 'always' });
  addPerson(db, 'ux', { runs: 'daily' });
  addPerson(db, 'perf', { template: 'performance-auditor', runs: 'every_n_merges', arg: 3 });
  addPerson(db, 'sec', { template: 'security-auditor', may: 'read', runs: 'daily', loop: 'p1' });
  addPerson(db, 'lead', { template: 'lead', may: 'tasks', runs: 'on_ask' });
  addPerson(db, 'pm', { template: 'product-manager', may: 'tasks', runs: 'ideas_low' });
  addPerson(db, 'rev', { template: 'reviewer', may: 'read', runs: 'every_change' });
  upgrade();

  assert.deepEqual(checkLoops(db), [
    { name: 'Daily checks', wakes: 'daily', arg: null, of_team: 1, state: 'running', people: ['ux', 'sec'] },
    { name: 'Checks every 3 merges', wakes: 'every_n_merges', arg: 3, of_team: 1, state: 'running', people: ['perf'] },
  ]);
  assert.deepEqual(all<{ id: string }>(db, "SELECT id FROM people WHERE coalesce(loop_id, project_id)='p1' ORDER BY sort").map((p) => p.id),
    ['eng', 'lead', 'pm', 'rev'], 'engineers, the lead, the product manager and the reviewer stay');
});

test('a running, a stopped, a stopping and a new project carry their state over', (t) => {
  const { db, upgrade } = old(t);
  const cases = [
    { id: 'p1', state: 'running', code: 'loop_running', becomes: 'running', reason: 'loop_running' },
    { id: 'p2', state: 'stopped', code: 'loop_limit', becomes: 'stopped', reason: 'loop_limit' },
    { id: 'p3', state: 'stopping', code: 'loop_stopping', becomes: 'stopped', reason: 'loop_stopped_owner' },
    { id: 'p4', state: 'setting_up', code: null, becomes: 'setting_up', reason: null },
  ];
  for (const c of cases) {
    addProject(db, c.id, c.id.toUpperCase(), {
      state: c.state, goal: 'fast', week_share: 75, started_at: 1234, state_reason_code: c.code, state_reason_tech: c.code && 'why',
      state_reason_plain: c.code && 'Why.', state_reason_plain_by: c.code && 'template',
    });
    addPerson(db, `${c.id}-ux`, { project: c.id });
  }
  upgrade();

  for (const c of cases) {
    const l = one<Record<string, unknown>>(db, "SELECT * FROM loops WHERE project_id=? AND job='check'", c.id);
    assert.deepEqual([l.state, l.goal, l.week_share, l.started_at, l.state_reason_code, l.reserve_pct],
      [c.becomes, 'fast', 75, 1234, c.reason, 0], c.id);
    if (c.state === 'stopping') assert.deepEqual([l.state_reason_tech, l.state_reason_plain], [words('loop_stopped_owner').tech, words('loop_stopped_owner').plain]);
  }
});

test('after the upgrade each person is due at the same times as before while the Build loop runs, and goes on when it is paused', (t) => {
  const { db, upgrade } = old(t);
  addProject(db, 'p1', 'N');
  addPerson(db, 'eng', { template: 'engineer', may: 'code', runs: 'always' });
  addPerson(db, 'daily', { runs: 'daily' });
  addPerson(db, 'change', { runs: 'every_change' });
  addPerson(db, 'merges', { runs: 'every_n_merges', arg: 2 });
  addPerson(db, 'minutes', { runs: 'every_minutes', arg: 45 });
  addPerson(db, 'asked', { runs: 'on_ask' });
  upgrade();

  assert.deepEqual(due(db, T0), ['daily', 'minutes']);
  looked(db, 'daily', T0);
  looked(db, 'minutes', T0);
  assert.deepEqual(due(db, T0 + 45 * MINUTE - 1), []);
  assert.deepEqual(due(db, T0 + 45 * MINUTE), ['minutes']);
  looked(db, 'minutes', T0 + 45 * MINUTE);
  // A daily look waits for a merge while the Build loop runs, as it always did.
  assert.deepEqual(due(db, T0 + 2 * DAY), ['minutes']);
  merge(db, T0 + 2 * DAY);
  assert.deepEqual(due(db, T0 + 2 * DAY + 1), ['change', 'daily', 'minutes']);
  merge(db, T0 + 2 * DAY + 2);
  assert.deepEqual(due(db, T0 + 2 * DAY + 3), ['change', 'daily', 'merges', 'minutes']);

  for (const p of ['daily', 'change', 'merges', 'minutes']) looked(db, p, T0 + 3 * DAY);
  db.prepare("UPDATE loops SET state='stopped' WHERE id='p1'").run();
  assert.deepEqual(due(db, T0 + 3 * DAY + HOUR), ['minutes']);
  // Nothing is merged while the Build loop is paused, so a daily loop no longer waits for it.
  assert.deepEqual(due(db, T0 + 4 * DAY), ['daily', 'minutes']);

  db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','Claude Code',1)").run();
  db.prepare("UPDATE people SET provider_id='v1'").run();
  const c = clock(T0 + 4 * DAY);
  const job = claimWork(makeCtx(db, c), 'm1', { free_engineer_slots: 1, free_test_slots: 1 });
  assert.equal((job?.payload as { role_name?: string } | undefined)?.role_name, 'look', 'a look is given out with the Build loop paused');
});

test('nothing is lost for a customised person, and no id changes', (t) => {
  const { db, upgrade } = old(t);
  addProject(db, 'p1', 'N');
  addPerson(db, 'eng', { template: 'engineer', may: 'code', runs: 'always' });
  addPerson(db, 'mine', { runs: 'daily', working: 0 });
  db.prepare(`UPDATE people SET name='Robin', job_line='Looks at it', instructions='Be strict.', count=2, model_tier='strong', effort='high',
    spend_share=17, model_id='model-x' WHERE id='mine'`).run();
  db.prepare("INSERT INTO assign_rules (id, project_id, person_id) VALUES ('r1','p1','mine')").run();
  db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, assignee_person_id, created_at, updated_at) VALUES ('N-1','p1',1,'T','ready',1,'[\"x\"]','mine',1,1)").run();
  const rows = () => all<Record<string, unknown>>(db, 'SELECT * FROM people ORDER BY id').map(({ loop_id: _l, ...rest }) => rest);
  const others = () => [all(db, 'SELECT * FROM assign_rules'), all(db, 'SELECT * FROM tasks')].map((r) => JSON.stringify(r));
  const before = rows();
  const kept = others();
  upgrade();

  assert.deepEqual(rows(), before, 'only the loop of a person changes; a resting person stays resting');
  assert.deepEqual(others(), kept);
  assert.deepEqual(checkLoops(db).map((l) => l.people), [['mine']]);
});

test('somebody who looked around from a maintain loop moves too; a checking loop of the owner keeps its people', (t) => {
  const { db, upgrade } = old(t);
  addProject(db, 'p1', 'N');
  db.exec("INSERT INTO loops (id, project_id, name, job, sort) VALUES ('m', 'p1', 'Upkeep', 'maintain', 1), ('c', 'p1', 'Mine', 'check', 2)");
  addPerson(db, 'up', { loop: 'm' });
  addPerson(db, 'own', { loop: 'c' });
  upgrade();

  assert.deepEqual(checkLoops(db).map((l) => [l.name, l.of_team, l.people]), [['Mine', 0, ['own']], ['Daily checks', 1, ['up']]]);
});

async function app(t: TestContext) {
  const s = setup(); t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db);
  const project = async () => {
    const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git', machine_id: machine.machine_id });
    assert.equal(made.status, 201);
    assert.equal((await s.call('POST', `/api/projects/${made.json.id}/finish`)).status, 200);
    return made.json.id as string;
  };
  const undoLine = async (r: { headers: Headers }) => {
    const u = await s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
    assert.equal(u.status, 200, JSON.stringify(u.json));
    return u;
  };
  const loops = async (p: string) => (await s.call('GET', `/api/projects/${p}/loops`)).json.loops as any[];
  const loopOf = (person: string) => one<{ job: string; wakes: string; of_team: number }>(s.db,
    'SELECT l.job, l.wakes, l.of_team FROM people p JOIN loops l ON l.id = coalesce(p.loop_id, p.project_id) WHERE p.id=?', person);
  return { ...s, project, undoLine, loops, loopOf };
}

/** The team's shape: each checking loop's rule with the jobs in it. */
const shape = (db: DatabaseSync, project: string) => checkLoops(db, project)
  .map(({ state: _s, people, ...l }) => ({ ...l, people: people.map((id) => one<{ template: string }>(db, 'SELECT template FROM people WHERE id=?', id).template).sort() }))
  .sort((a, b) => a.name.localeCompare(b.name));

test('a new project and a preset change give the same shape as the upgrade', async (t) => {
  const s = await app(t);
  /** What the upgrade makes of a team that had this preset's people before. */
  const upgraded = (preset: string) => {
    const { db, upgrade } = old(t);
    addProject(db, 'p1', 'N');
    for (const m of BUILTIN_PRESETS.find((p) => p.id === preset)!.people) {
      const tpl = PERSON_TEMPLATES[m.template]!;
      addPerson(db, m.template, { template: m.template, may: tpl.may, runs: tpl.runs, arg: tpl.runs_arg ?? null });
    }
    upgrade();
    return shape(db, 'p1');
  };

  const p = await s.project();
  assert.deepEqual(shape(s.db, p), upgraded('product-team'));
  assert.ok(shape(s.db, p).length > 1);

  const lookers = () => all<{ id: string }>(s.db, `SELECT id FROM people WHERE project_id=? AND working=1 AND may IN ('read','tasks')
    AND template NOT IN ('engineer','reviewer','lead','product-manager')`, p);
  for (const preset of BUILTIN_PRESETS) {
    const r = await s.call('PATCH', `/api/loops/${p}/settings`, { preset_id: preset.id });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    for (const person of lookers()) assert.deepEqual([s.loopOf(person.id).job, s.loopOf(person.id).of_team], ['check', 1], preset.id);
    const working = new Set(lookers().map((x) => x.id));
    const now = shape(s.db, p).map((l) => ({ ...l, people: l.people.filter((job) => [...working].some((id) => one<{ template: string }>(s.db, 'SELECT template FROM people WHERE id=?', id).template === job)) }));
    assert.deepEqual(now.filter((l) => l.people.length), upgraded(preset.id), preset.id);
  }
});

test('a team checking loop left with nobody by an Undo is not listed, and is used again', async (t) => {
  const s = await app(t);
  const p = await s.project();
  const names = async () => (await s.loops(p)).map((l) => l.name);
  const before = await names();
  const add = () => s.call('POST', `/api/projects/${p}/people`, { template: 'translator', name: 'Tia', job_line: 'Translates' });
  const added = await add();
  assert.equal(added.status, 201);
  assert.deepEqual(await names(), [...before, 'Checks every 10 merges']);
  await s.undoLine(added);
  assert.deepEqual(await names(), before);
  await add();
  assert.equal(one<{ n: number }>(s.db, "SELECT count(*) AS n FROM loops WHERE project_id=? AND name='Checks every 10 merges'", p).n, 1);
});

test('a changed permission moves a person between the Build loop and a checking loop, and Undo moves them back', async (t) => {
  const s = await app(t);
  const p = await s.project();
  const added = await s.call('POST', `/api/projects/${p}/people`, { template: 'custom', name: 'Kim', job_line: 'Looks', may: 'tasks' });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const id = added.json.id as string;
  assert.deepEqual([added.json.runs, s.loopOf(id).wakes], ['daily', 'daily'], 'a job of the owner\'s own looks daily');

  const codes = await s.call('PATCH', `/api/people/${id}`, { may: 'code' });
  assert.equal(s.loopOf(id).job, 'build');
  await s.undoLine(codes);
  assert.equal(s.loopOf(id).job, 'check');
});

test('a loop that does not check refuses somebody who only looks around, in both wordings', async (t) => {
  const s = await app(t);
  const p = await s.project();
  const lines = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  const before = lines();
  const r = await s.call('POST', `/api/projects/${p}/loops`, { name: 'Look after', job: 'maintain', people: [{ template: 'qa-tester', count: 1 }] });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.deepEqual([r.json.code, r.json.tech, r.json.error], ['loop_people_need_check', words('loop_people_need_check').tech, words('loop_people_need_check').plain]);
  assert.equal(lines(), before);
});

test('the first Start of Build starts the team\'s checking loops, and its Undo takes both back', async (t) => {
  const s = await app(t);
  const p = await s.project();
  const states = () => all<{ state: string }>(s.db, 'SELECT state FROM loops WHERE project_id=? AND (id=project_id OR of_team=1)', p).map((l) => l.state);
  assert.ok(states().length > 1);
  assert.deepEqual([...new Set(states())], ['setting_up']);
  const started = await s.call('POST', `/api/loops/${p}/start`);
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.deepEqual([...new Set(states())], ['running']);
  await s.undoLine(started);
  assert.deepEqual([...new Set(states())], ['setting_up']);
});

test('an Undo line of a person from before the upgrade still works', (t) => {
  const { db, upgrade } = old(t);
  addProject(db, 'p1', 'N');
  addPerson(db, 'renamed');
  addPerson(db, 'promoted', { may: 'code' });
  const read = (id: string) => ({ ...one<Record<string, unknown>>(db, `SELECT ${PERSON} FROM people WHERE id=?`, id) }) as Record<string, string | number | null>;
  const line = (id: string, sql: string) => {
    const before = read(id);
    db.prepare(sql).run(id);
    return record(db, { actor: 'owner', via: 'login', table: 'people', rowId: id, before, after: read(id) });
  };
  const rename = line('renamed', "UPDATE people SET name='Robin' WHERE id=?");
  // Before this change they looked around; it let them change code.
  db.prepare("UPDATE people SET may='tasks' WHERE id='promoted'").run();
  const may = line('promoted', "UPDATE people SET may='code' WHERE id=?");
  upgrade();

  undo(db, rename);
  assert.equal(read('renamed').name, 'renamed');
  assert.deepEqual(checkLoops(db).map((l) => l.people), [['renamed']], 'they stay in their checking loop');

  undo(db, may);
  assert.equal(read('promoted').may, 'tasks');
  assert.deepEqual(checkLoops(db).map((l) => l.people), [['renamed', 'promoted']], 'who looks around again joins a checking loop');
});

test('an Undo line from before the upgrade that changed a schedule moves the person back to it, and so does its Undo', (t) => {
  const { db, upgrade } = old(t);
  addProject(db, 'p1', 'N');
  addPerson(db, 'often', { runs: 'on_ask' });
  addPerson(db, 'counted', { runs: 'every_n_merges', arg: 20 });
  const read = (id: string) => ({ ...one<Record<string, unknown>>(db, `SELECT ${PERSON} FROM people WHERE id=?`, id) }) as Record<string, string | number | null>;
  const line = (id: string, sql: string) => {
    const before = read(id);
    db.prepare(sql).run(id);
    return record(db, { actor: 'owner', via: 'login', table: 'people', rowId: id, before, after: read(id) });
  };
  const daily = line('often', "UPDATE people SET runs='daily' WHERE id=?");
  const sooner = line('counted', "UPDATE people SET runs_arg=5 WHERE id=?");
  upgrade();
  const where = () => checkLoops(db).filter((l) => l.people.length).map((l) => [l.name, l.people]).sort();
  const upgraded = [['Checks every 5 merges', ['counted']], ['Daily checks', ['often']]];
  assert.deepEqual(where(), upgraded);

  const back = undo(db, daily);
  assert.deepEqual([read('often').runs, checkLoops(db).find((l) => l.people.includes('often'))!.wakes], ['on_ask', 'on_ask']);
  undo(db, sooner);
  assert.deepEqual(where(), [['Checks every 20 merges', ['counted']], ['Checks when you ask', ['often']]]);

  undo(db, back.changeId);
  assert.deepEqual(where(), [['Checks every 20 merges', ['counted']], ['Daily checks', ['often']]]);
});

test('another ready-made job moves a person to the loop for its schedule; a loop the owner retimed keeps them otherwise', async (t) => {
  const s = await app(t);
  const p = await s.project();
  const added = await s.call('POST', `/api/projects/${p}/people`, { template: 'custom', name: 'Kim', job_line: 'Looks', may: 'tasks' });
  const id = added.json.id as string;
  assert.equal(s.loopOf(id).wakes, 'daily');

  const other = await s.call('PATCH', `/api/people/${id}`, { template: 'translator' });
  assert.equal(other.status, 200, JSON.stringify(other.json));
  assert.deepEqual([s.loopOf(id).wakes, s.loopOf(id).of_team], ['every_n_merges', 1]);
  await s.undoLine(other);
  assert.equal(s.loopOf(id).wakes, 'daily');

  // The owner decides when a loop wakes: a change that leaves the person's job alone moves nobody out of it.
  s.db.prepare("UPDATE loops SET wakes='on_ask' WHERE id=(SELECT loop_id FROM people WHERE id=?)").run(id);
  const renamed = await s.call('PATCH', `/api/people/${id}`, { name: 'Robin', may: 'read' });
  assert.equal(s.loopOf(id).wakes, 'on_ask');
  await s.undoLine(renamed);
  assert.equal(s.loopOf(id).wakes, 'on_ask');
});

test('sample projects load with their checking loops and are removed whole', () => {
  const db = openDb(':memory:');
  seedPresets(db);
  const count = (table: string) => one<{ n: number }>(db, `SELECT count(*) AS n FROM ${table}`).n;
  addSampleProjects(db, T0);
  assert.ok(one<{ n: number }>(db, "SELECT count(*) AS n FROM loops WHERE job='check'").n > 0);
  assert.equal(removeSampleData(db), true);
  assert.deepEqual([count('projects'), count('loops'), count('people')], [0, 0, 0]);
  db.close();
});

test('a person with each value of runs upgrades, and the app opens', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-runs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = new DatabaseSync(join(dir, 'vibmngr.db'));
  migrate(first, 13);
  first.exec("INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready')");
  addProject(first, 'p1', 'N');
  const values = ['always', 'every_change', 'every_n_merges', 'daily', 'on_ask', 'queue_low', 'ideas_low', 'every_minutes'];
  for (const runs of values) addPerson(first, `by-${runs}`, { runs });
  first.close();

  const db = openData(dir, () => {}, 'test-fingerprint');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const server = createApp({
    db, auth, hub: new Hub({ firstId: 0 }), limiter: new LoginLimiter(), trustProxy: true, dailyCopies: dailyCopies({ db, dataDir: dir }), dataDir: dir,
    copyNow: () => safetyCopy(db, dir), manualCopies: () => listSafetyCopies(dir), version: 'test', commit: 'test',
  });
  const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
  const login = await server.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const get = async (path: string) => {
    const r = await server.request(path, { headers: { ...headers, cookie: login.headers.get('set-cookie')!.split(';')[0]! } });
    assert.equal(r.status, 200, path);
    return r.json() as Promise<any>;
  };

  assert.equal((await get('/api/projects/p1/people')).people.length, values.length);
  const loops = (await get('/api/projects/p1/loops')).loops as any[];
  assert.equal(loops.length, 8, 'Build and one loop for each rule; always joins on_ask');
  assert.deepEqual(checkLoops(db).map((l) => [l.wakes, l.arg, l.people]).sort(), [
    ['daily', null, ['by-daily']], ['every_change', null, ['by-every_change']], ['every_minutes', 10, ['by-every_minutes']],
    ['every_n_merges', 5, ['by-every_n_merges']], ['ideas_low', null, ['by-ideas_low']], ['on_ask', null, ['by-always', 'by-on_ask']],
    ['queue_low', null, ['by-queue_low']],
  ].sort());
});

test('a feature designer who ran on low ideas still makes ideas, and an auditor tasks', (t) => {
  const { db, upgrade } = old(t);
  addProject(db, 'p1', 'N');
  addPerson(db, 'designer', { template: 'feature-designer', runs: 'ideas_low' });
  addPerson(db, 'auditor', { template: 'security-auditor', runs: 'daily' });
  upgrade();

  const answer = (title: string) => ({ findings_found: [{ title, description: 'The bar is cut off.', where: 'web/src/bar.tsx', severity: 'high' }] });
  const apply = (id: string, title: string) => {
    const r = applyFindings(db, id, answer(title), { now: T0, publish: () => {} });
    assert.ok(r.ok, JSON.stringify(r));
    return r.to;
  };
  assert.equal(apply('designer', 'Dark mode'), 'ideas');
  assert.equal(apply('auditor', 'Open redirect'), 'tasks');
});

test('a saved preset that still holds a schedule is read without an error', async (t) => {
  const s = await app(t);
  s.db.prepare("INSERT INTO presets (id, name, line, people, defaults, builtin) VALUES ('old','Old','An old one',?,?,0)")
    .run(JSON.stringify([{ template: 'engineer', count: 1 }, { template: 'qa-tester', count: 1, runs: 'every_minutes', runs_arg: 3 }]), JSON.stringify({ runs: 'daily', runs_arg: 3 }));
  const listed = await s.call('GET', '/api/presets');
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  const p = await s.project();
  const r = await s.call('PATCH', `/api/loops/${p}/settings`, { preset_id: 'old' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // The person form's schema knows no schedule any more.
  assert.equal(validateChange('person', { runs: 'daily' }).ok, false);
});
