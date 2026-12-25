// The product manager is asked again when the open items of the plan change, as when the goals do: after the shortest time
// between two runs, not after a day. Their order does not count.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { GOALS_JOBS } from '../server/engine/goals-job.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { finishWork } from '../server/engine/report.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import type { ClaimedJob, FinishRequest, GoalsPayload } from '../shared/runner-api.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const MINUTE = 60_000;
/** The shortest time between two runs. */
const WAIT = 10 * MINUTE;
const DAY = 24 * 60 * MINUTE;

const EMPTY: FinishRequest = { result: { outcome: 'ok', answer: { new_tasks: [] } } };
const ENV: FinishRequest = { result: { outcome: 'env_failed', detail: 'the login is broken' } };

const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'owner' });
const promise = (text: string): NewPlanItem => ({ kind: 'promise', text, askedBy: 'owner' });

/** A running loop with a product manager who is due: its only task, N-1, is merged and its one goal is open. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, instructions, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'Make the battery easy to read',?)").run(c.now);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','OT','Other',0)").run();
  c.tick(5000);

  const add = (items: NewPlanItem[], project = 'p1') => addPlanItems(ctx, project, items, { actor: 'owner', via: 'app' }).ids;
  const set = (id: string, column: 'text' | 'slice' | 'state' | 'rank', value: string | number) =>
    s.db.prepare(`UPDATE plan_items SET ${column}=? WHERE id=?`).run(value, id);
  const claim = (): ClaimedJob | null => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const newest = () => one<{ id: string; created_at: number; payload: string }>(s.db, `SELECT id, created_at, payload FROM jobs WHERE ${GOALS_JOBS} ORDER BY created_at DESC, rowid DESC LIMIT 1`);
  /** A goals job is handed out now and ends with `body` a minute later. Returns what it was given. */
  const run = (body: FinishRequest = EMPTY, why = ''): GoalsPayload => {
    const job = claim();
    assert.ok(job, `a goals job was handed out ${why}`);
    const payload = job.payload as unknown as GoalsPayload;
    assert.equal(payload.role_name, 'goals');
    c.tick(MINUTE);
    finishWork(ctx, m.machine_id, job.id, body);
    return payload;
  };
  /** Nothing is handed out `since` after the newest run was made. */
  const nothingAt = (since: number, why = '') => {
    c.now = newest().created_at + since;
    assert.equal(claim(), null, `${why} after ${since / MINUTE} minutes`);
  };
  const runAfter = (since: number, body: FinishRequest = EMPTY, why = '') => { c.now = newest().created_at + since; return run(body, why); };
  /** A change is seen once the shortest time has passed, and not before; then the same plan is not asked about again. */
  const asksAgain = (why: string) => {
    nothingAt(WAIT - 1, why);
    const payload = runAfter(WAIT, EMPTY, why);
    nothingAt(WAIT, `${why}, once asked,`);
    return payload;
  };
  /** Rewrites what the newest goals job stored. */
  const damage = (change: (payload: Record<string, unknown>) => void) => {
    const job = newest();
    const payload = JSON.parse(job.payload);
    change(payload);
    s.db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(payload), job.id);
  };
  const rests = () => all(s.db, "SELECT 1 FROM events WHERE text_code='pm_goals_failed'").length;
  return { s, c, add, set, run, runAfter, nothingAt, asksAgain, damage, rests };
}

test('adding, rewording, moving to another part, dropping and opening again each lead to a new ask', (t) => {
  const w = world(t);
  const [first] = w.add([part('See a recipe'), part('Share a recipe', 2)]);
  const marks = [w.run().plan_mark];
  const changes: [string, () => void][] = [
    ['adding', () => { w.add([promise('Nothing is lost')]); }],
    ['rewording', () => w.set(first, 'text', 'Read a recipe')],
    ['moving to another part', () => w.set(first, 'slice', 2)],
    ['dropping', () => w.set(first, 'state', 'dropped')],
    ['opening again', () => w.set(first, 'state', 'open')],
  ];
  for (const [name, change] of changes) {
    change();
    const mark = w.asksAgain(name).plan_mark;
    assert.equal(typeof mark, 'string', name);
    assert.notEqual(mark, marks.at(-1), name);
    marks.push(mark);
  }
});

test('dropping the last open item leads to a new ask, without the mark', (t) => {
  const w = world(t);
  const [only] = w.add([part('See a recipe')]);
  w.run();
  w.set(only, 'state', 'dropped');
  assert.equal('plan_mark' in w.asksAgain('dropping the last item'), false);
});

test('a new order alone does not lead to a new ask', (t) => {
  const w = world(t);
  const [first] = w.add([part('See a recipe'), part('Add a recipe')]);
  w.run();
  w.set(first, 'rank', 100);
  for (const since of [WAIT, DAY - 1]) w.nothingAt(since, 'a new order');
  w.runAfter(DAY);
});

test('a change in the plan of another project does not lead to a new ask', (t) => {
  const w = world(t);
  w.add([part('See a recipe')]);
  w.run();
  w.add([part('Of another project')], 'p2');
  for (const since of [WAIT, DAY - 1]) w.nothingAt(since, 'another plan');
});

test('a project without plan items waits a day as before, and its payload has no new field', (t) => {
  const w = world(t);
  const payload = w.run();
  assert.deepEqual(Object.keys(payload).sort(),
    ['goals', 'kind', 'max_seconds', 'max_usd', 'person_id', 'project', 'prompt', 'role', 'role_name', 'schema']);
  for (const since of [WAIT, DAY - 1]) w.nothingAt(since);
  w.runAfter(DAY);
});

test('a changed plan ends the rest after failures, and a fresh row of failures is needed before the next', (t) => {
  const w = world(t);
  w.run(ENV);
  for (let i = 1; i < ENV_FAILED_CAP; i++) w.runAfter(WAIT, ENV);
  assert.equal(w.rests(), 1);
  w.nothingAt(DAY - 1, 'resting');
  w.add([part('See a recipe')]);
  w.runAfter(WAIT, ENV, 'the plan changed');
  for (let i = 2; i < ENV_FAILED_CAP; i++) w.runAfter(WAIT, ENV);
  assert.equal(w.rests(), 1, 'the failures before the change are not counted');
  w.runAfter(WAIT, ENV);
  assert.equal(w.rests(), 2);
  w.nothingAt(WAIT, 'resting again');
});

test('a change of the plan between failures starts the row anew', (t) => {
  const w = world(t);
  w.run(ENV);
  for (let i = 2; i < ENV_FAILED_CAP; i++) w.runAfter(WAIT, ENV);
  w.add([part('See a recipe')]);
  w.runAfter(WAIT, ENV);
  w.runAfter(WAIT, ENV);
  assert.equal(w.rests(), 0);
});

test('a job stored without the mark counts as changed only when there are open items now', (t) => {
  const bare = world(t);
  bare.run();
  bare.damage((p) => { delete p.plan_mark; });
  bare.nothingAt(WAIT, 'no items');

  const w = world(t);
  w.add([part('See a recipe')]);
  w.run();
  w.damage((p) => { delete p.plan_mark; });
  w.asksAgain('stored before the mark');
});

test('a damaged stored payload does not throw, and is asked about again', (t) => {
  for (const [name, goals, mark] of [['wrong types', 'none', 7], ['nulls', null, null], ['odd entries', [null, 3], {}]] as const) {
    const w = world(t);
    w.add([part('See a recipe')]);
    w.run();
    w.damage((p) => { p.goals = goals; p.plan_mark = mark; });
    w.asksAgain(name);
  }
});
