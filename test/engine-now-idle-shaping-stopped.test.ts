// Now's idle line when the product manager is shaping a task, or has stopped trying and the owner has to act: it says so
// instead of that no task is ready. Worked out when read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import type { AskAnswer } from '../shared/ask.ts';
import type { Words } from '../shared/api.ts';
import type { Cause } from '../shared/flow.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const LIMIT: Cause = { code: 'waiting_limit', params: { window: 'week', until: '18:00' } };
const STOPPED: Cause = { code: 'triage_stopped', params: {} };
const MACHINE_STOPPED: Cause = { code: 'triage_machine_stopped', params: {} };

/** A running loop on one computer and no ready task. */
async function world(t: test.TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const { machine_id: machine } = joinMachine(s.db);
  seedProject(s.db, machine);
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  await s.login();
  const seen = Math.floor(c.now / MIN) * MIN - 20 * MIN;
  const sleep = () => s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(seen, machine);
  const away = () => words('waiting_machine_away', { machineName: 'Laptop', since: new Date(seen).toISOString().slice(11, 16) });
  let seq = 0;
  /** A task in triage, with the wait the engine would write. */
  const task = (cause: Cause | null, project = 'p1') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`] });
    s.db.prepare("UPDATE tasks SET project_id=?, stage='triage' WHERE id=?").run(project, id);
    if (cause) setPhase(s.db, { id, project_id: project }, { phase: cause.code === 'waiting_limit' ? 'waiting_limit' : 'waiting_start', cause }, c.now);
    return id;
  };
  const job = (id: string) => s.db.prepare(`INSERT INTO jobs (id, kind, project_id, task_id, payload, state, created_at) VALUES (?,'role','p1',?,'{"role_name":"pm"}','leased',?)`).run(`j-${id}`, id, T0);
  const done = (id: string) => s.db.prepare("UPDATE jobs SET state='done' WHERE task_id=?").run(id);
  const since = (id: string, at: number) => s.db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(at, id);
  return { s, sleep, away, task, job, done, since };
}
type World = Awaited<ReturnType<typeof world>>;

async function idle(w: World): Promise<Words> {
  const res = await w.s.call('GET', '/api/now?since=0');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return (res.json as NowAnswer).figures.idle;
}

const both = ({ tech, plain }: Words) => ({ tech, plain });
const nothing = both(words('idle_nothing_ready'));
const shaping = both(words('idle_shaping'));
const limit = both(words('waiting_limit', LIMIT.params));
const stopped = (id: string) => both(words('idle_shaping_stopped', { other: id, otherTitle: `Task ${id}` }));
const written = (w: World) => ['tasks', 'phases', 'events', 'jobs', 'machines'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`));

test('a task being shaped is said, also beside a held one, until the job ends; reading writes nothing', async (t) => {
  const w = await world(t);
  const id = w.task(null);
  w.job(id);
  const rows = written(w);
  assert.deepEqual(await idle(w), shaping);
  assert.deepEqual(written(w), rows);

  const held = w.task(LIMIT);
  assert.deepEqual(await idle(w), shaping);
  w.done(id);
  w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id IN (?,?)").run(id, held);
  assert.deepEqual(await idle(w), nothing);
});

test('a job on a computer that is asleep names the computer', async (t) => {
  const w = await world(t);
  w.job(w.task(null));
  w.sleep();
  assert.deepEqual(await idle(w), both(w.away()));
});

test('stopped shaping names the task by title, with its id only in the technical wording, also with the computer asleep', async (t) => {
  for (const cause of [STOPPED, MACHINE_STOPPED]) {
    const w = await world(t);
    const id = w.task(cause);
    const line = await idle(w);
    assert.deepEqual(line, stopped(id), cause.code);
    assert.ok(line.plain.includes(`"Task ${id}"`), line.plain);
    assert.equal(line.plain.replace(`"Task ${id}"`, '').includes(id), false, line.plain);
    assert.ok(line.tech.includes(id), line.tech);
    w.sleep();
    assert.deepEqual(await idle(w), stopped(id), `${cause.code}, asleep`);
  }
});

test('the wording without a title is still a whole sentence', () => {
  assert.equal(words('idle_shaping_stopped').plain, 'The product manager has stopped trying to shape a task. Open that task to see why and what to do.');
});

test('of two stopped tasks the one that has waited longest is named', async (t) => {
  const w = await world(t);
  const first = w.task(STOPPED);
  const next = w.task(MACHINE_STOPPED);
  w.since(first, T0 - MIN);
  w.since(next, T0 - 2 * MIN);
  assert.deepEqual(await idle(w), stopped(next));
  w.since(first, T0 - 3 * MIN);
  assert.deepEqual(await idle(w), stopped(first));
});

test('the other tasks decide before a stopped one', async (t) => {
  const held = await world(t);
  held.task(STOPPED);
  held.task(LIMIT);
  assert.deepEqual(await idle(held), limit);

  const ordinary = await world(t);
  ordinary.task(STOPPED);
  ordinary.task({ code: 'waiting_pm', params: {} });
  assert.deepEqual(await idle(ordinary), nothing);
});

test('a ready task and started work go first', async (t) => {
  for (const stage of ['ready', 'merging'] as const) {
    const w = await world(t);
    w.task(STOPPED);
    w.job(w.task(null));
    addTask(w.s.db, 'N-9', 9, { stage });
    assert.deepEqual(await idle(w), stage === 'ready' ? both(words('waiting_start')) : nothing, stage);
  }
});

test('a stopped task the owner keeps, or one of a loop that does not run, is not named', async (t) => {
  const kept = await world(t);
  const own = kept.task(STOPPED);
  kept.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(own);
  assert.deepEqual(await idle(kept), nothing);

  const w = await world(t);
  const other = joinMachine(w.s.db, 'Desktop').machine_id;
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(other, T0);
  w.s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  w.task(STOPPED);
  w.s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  assert.deepEqual(await idle(w), nothing);
});

test("Ask's first line ends with the same sentence while a task is being shaped", async (t) => {
  const w = await world(t);
  w.job(w.task(null));
  const res = await w.s.call('GET', '/api/ask?q=waiting&since=0');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const { lead } = res.json as AskAnswer;
  const line = await idle(w);
  assert.deepEqual(line, shaping);
  assert.ok(lead.plain.endsWith(line.plain), lead.plain);
  assert.ok(lead.tech.endsWith(line.tech), lead.tech);
});
