// The team's fast checking loops belong to Build: they end when Build ends on its Finish-by date, and start with it again.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { dayMonth } from '../shared/day-month.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60_000;
const PAST = T0 - DAY;
const slots = { free_engineer_slots: 2, free_test_slots: 2 };

interface Row { state: string; state_reason_code: string | null; state_reason_tech: string | null; state_reason_plain: string | null; started_at: number | null }
interface Check { project?: string; goal?: string; ofTeam?: number; startedAt?: number | null; state?: string; reason?: string }

/** A project 'p1' whose fast Build loop is past its date, with the team's running fast checking loop 'c1'. */
async function world(t: TestContext) {
  const s = setup({ app: { now: () => T0 } }); t.after(s.close);
  await s.login();
  const c = clock(); const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=4, test_slots=4, last_seen_at=?").run(T0);
  seedProject(s.db, machine, { engineersMax: 3 });
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("UPDATE loops SET goal='fast', finish_by=?, started_at=? WHERE id='p1'").run(PAST, PAST - 1000);

  const check = (id: string, o: Check = {}) => {
    const reason = o.reason ?? null;
    s.db.prepare(`INSERT INTO loops (id, project_id, name, job, wakes, of_team, sort, state, goal, started_at, engineers_max, state_reason_code, state_reason_tech, state_reason_plain)
      VALUES (?,?,?,'check','daily',?,?,?,?,?,0,?,?,?)`)
      .run(id, o.project ?? 'p1', id, o.ofTeam ?? 1, all(s.db, 'SELECT 1 FROM loops').length + 1, o.state ?? 'running', o.goal ?? 'fast',
        o.startedAt === undefined ? PAST - 1000 : o.startedAt, reason, reason, reason);
  };
  check('c1');

  const row = (id: string) => one<Row>(s.db, 'SELECT state, state_reason_code, state_reason_tech, state_reason_plain, started_at FROM loops WHERE id=?', id);
  const state = (id: string) => [row(id).state, row(id).state_reason_code];
  const history = () => all(s.db, "SELECT 1 FROM events WHERE kind='loop'").length;
  const published = (work: () => void) => { const from = ctx.seen.length; work(); return ctx.seen.slice(from).map((m) => m.topic); };
  const sweep = () => published(() => expireLeases(ctx));
  const writes = () => one<{ n: number }>(s.db, 'SELECT total_changes() n').n;
  return { ...s, ctx, machine, check, row, state, history, sweep, writes };
}

const FINISHED = ['stopped', 'loop_finished'];
const RUNNING = 'running';

test('(1) one sweep past the date stops Build and its fast checking loop, with one history line', async (t) => {
  const w = await world(t);
  assert.deepEqual(w.sweep(), ['loops']);
  assert.deepEqual(w.state('p1'), FINISHED);
  assert.deepEqual(w.state('c1'), FINISHED);
  const check = w.row('c1');
  assert.ok(check.state_reason_tech);
  assert.equal(check.state_reason_tech, w.row('p1').state_reason_tech);
  assert.equal(check.state_reason_plain, `Finished: the date you set (${dayMonth(PAST)}) has come.`);
  assert.equal(check.state_reason_plain, w.row('p1').state_reason_plain);
  assert.equal(w.history(), 1);
  const before = w.writes();
  assert.deepEqual(w.sweep(), []);
  assert.equal(w.writes(), before, 'a second sweep writes nothing');
});

/** Somebody who looks around in 'c1', and a task in review. */
function addAuditor(w: Awaited<ReturnType<typeof world>>) {
  const who = PERSON_TEMPLATES['security-auditor']!;
  w.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }, { id: 'model-strong', tier: 'strong', label: 'B' }]), T0);
  w.db.prepare(`INSERT INTO people (id, project_id, loop_id, template, name, job_line, instructions, may, runs, working, provider_id, model_tier, effort)
    VALUES ('a1','p1','c1','security-auditor',?,?,?,?,?,1,'v1',?,?)`)
    .run(who.name, who.job_line, who.instructions, who.may, who.runs, who.model_tier, who.effort);
  addTask(w.db, 'N-1', 1, { stage: 'review' });
}
const looks = (w: Awaited<ReturnType<typeof world>>) => {
  for (let i = 0; i < 4; i++) claimWork(w.ctx, w.machine, slots);
  return all(w.db, `SELECT 1 FROM jobs WHERE payload LIKE '%"role_name":"look"%'`).length;
};

test('(2) with a task still in review the check is already stopped, and hands out no look-around', async (t) => {
  // Before the date the same team does get a look-around.
  const early = await world(t);
  addAuditor(early);
  early.db.prepare("UPDATE loops SET finish_by=? WHERE id='p1'").run(T0 + DAY);
  assert.equal(looks(early), 1);

  const w = await world(t);
  addAuditor(w);
  w.sweep();
  assert.deepEqual(w.state('p1'), ['stopping', 'loop_finished']);
  assert.deepEqual(w.state('c1'), FINISHED);
  assert.equal(looks(w), 0);
});

test('(3) a Build that had already finished while its check still runs: the next sweep stops the check', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE loops SET state='stopped', state_reason_code='loop_finished' WHERE id='p1'").run();
  assert.deepEqual(w.sweep(), ['loops']);
  assert.deepEqual(w.state('c1'), FINISHED);
  assert.equal(w.history(), 0);
});

test('(4) other checking loops are left alone', async (t) => {
  const w = await world(t);
  w.check('own', { ofTeam: 0 });
  w.check('steady', { goal: 'steady' });
  w.check('later', { startedAt: PAST + 1000 });
  w.check('never-started', { startedAt: null });
  w.db.prepare("INSERT INTO projects (id, name, key, created_at) VALUES ('p2','Two','TW',?)").run(T0);
  w.db.prepare("INSERT INTO loops (project_id, state, goal, finish_by, started_at) VALUES ('p2','running','fast',?,?)").run(T0 + DAY, PAST);
  w.check('other', { project: 'p2' });
  w.sweep();
  for (const id of ['own', 'steady', 'later', 'other']) assert.equal(w.row(id).state, RUNNING, id);
  assert.deepEqual(w.state('never-started'), FINISHED);

  const stopped = await world(t);
  stopped.db.prepare("UPDATE loops SET state='stopped', state_reason_code='loop_stopped_owner' WHERE id='p1'").run();
  assert.deepEqual(stopped.sweep(), []);
  assert.equal(stopped.row('c1').state, RUNNING);
});

test('(5) Start of the finished Build starts the check too, and one Undo puts both back', async (t) => {
  const w = await world(t);
  w.sweep();
  const started = await w.call('POST', '/api/loops/p1/start');
  assert.equal(started.status, 200);
  assert.deepEqual([w.row('p1').state, w.row('c1').state], [RUNNING, RUNNING]);
  assert.equal(w.row('c1').started_at, T0);
  assert.deepEqual(w.sweep(), []);
  assert.deepEqual([w.row('p1').state, w.row('c1').state], [RUNNING, RUNNING]);

  assert.equal((await w.call('POST', `/api/undo/${started.headers.get('x-change-id')}`)).status, 200);
  assert.deepEqual(w.state('p1'), FINISHED);
  assert.deepEqual(w.state('c1'), FINISHED);
  assert.equal(w.row('c1').started_at, PAST - 1000);
});

test('(5) Start of a finished Build that is still stopping starts the check too', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-1', 1, { stage: 'review' });
  w.sweep();
  assert.equal(w.row('p1').state, 'stopping');
  await w.call('POST', '/api/loops/p1/start');
  assert.deepEqual([w.row('p1').state, w.row('c1').state], [RUNNING, RUNNING]);
});

test('(6) a checking loop the owner paused is not started by that Start', async (t) => {
  const w = await world(t);
  w.check('paused', { state: 'stopped', reason: 'loop_stopped_owner' });
  w.sweep();
  await w.call('POST', '/api/loops/p1/start');
  assert.equal(w.row('c1').state, RUNNING);
  assert.deepEqual(w.state('paused'), ['stopped', 'loop_stopped_owner']);
});

test('(7) when a maintenance loop reaches its own date, the checks of the team go on', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE loops SET finish_by=? WHERE id='p1'").run(T0 + DAY);
  w.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state, goal, finish_by, started_at) VALUES ('m','p1','Look after','maintain',9,'running','fast',?,?)")
    .run(PAST, PAST - 1000);
  w.sweep();
  assert.deepEqual(w.state('m'), FINISHED);
  assert.equal(w.row('p1').state, RUNNING);
  assert.equal(w.row('c1').state, RUNNING);
});
