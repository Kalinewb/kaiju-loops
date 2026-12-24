// Now's idle line when the only open work waits for the product manager (to be shaped or split) and something holds it: a
// computer that is away, a usage limit, the loop's pace or the rest after a failure. It names that instead of saying that no
// task is ready, but only when every such task is held up. Worked out when read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import { waitingLead } from '../shared/ask.ts';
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
  const sleep = (id: string = machine) => s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(seen, id);
  /** What a computer being away says. */
  const away = (name = 'Laptop') => words('waiting_machine_away', { machineName: name, since: new Date(seen).toISOString().slice(11, 16) });
  let seq = 0;
  /** A task in triage or held for its split, with the wait the engine would write. */
  const task = (stage: 'triage' | 'held', cause: Cause | null, project = 'p1') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`] });
    s.db.prepare('UPDATE tasks SET project_id=?, stage=? WHERE id=?').run(project, stage, id);
    if (cause) setPhase(s.db, { id, project_id: project }, { phase: cause.code === 'waiting_limit' ? 'waiting_limit' : stage === 'held' ? 'held' : 'waiting_start', cause }, c.now);
    return id;
  };
  /** A second project on its own computer, with a loop that runs. */
  const second = () => {
    const other = joinMachine(s.db, 'Desktop').machine_id;
    s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(other, T0);
    s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
    return other;
  };
  const since = (id: string, at: number) => s.db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(at, id);
  return { s, c, sleep, away, task, second, since };
}
type World = Awaited<ReturnType<typeof world>>;

async function idle(w: World): Promise<Words> {
  const res = await w.s.call('GET', '/api/now?since=0');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return (res.json as NowAnswer).figures.idle;
}

const both = ({ tech, plain }: Words) => ({ tech, plain });
const nothing = both(words('idle_nothing_ready'));
const limit = both(words('waiting_limit', LIMIT.params));
const written = (w: World) => ['tasks', 'phases', 'events', 'jobs', 'machines'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`));

test('a task to be shaped on a computer that is away gives the away reason, and reading writes nothing', async (t) => {
  const w = await world(t);
  w.task('triage', null);
  assert.deepEqual(await idle(w), nothing);
  w.sleep();
  const rows = written(w);
  assert.deepEqual(await idle(w), both(w.away()));
  assert.deepEqual(written(w), rows);
});

test('a task to be shaped and a split, both held by the usage limit, give that reason with its time', async (t) => {
  const w = await world(t);
  w.task('triage', LIMIT);
  w.task('held', LIMIT);
  assert.deepEqual(await idle(w), limit);
  assert.match(limit.plain, /18:00/);
});

test('a pace wait, a kept share and a rest after a failure are given too', async (t) => {
  const causes: Cause[] = [
    { code: 'waiting_pace', params: { used: 40, share: 30 } },
    { code: 'waiting_reserve', params: { reserve: 20, job: 'maintain' } },
    { code: 'waiting_retry', params: { until: '10:05' } },
  ];
  for (const cause of causes) {
    const w = await world(t);
    w.task('triage', cause);
    assert.deepEqual(await idle(w), both(words(cause.code, cause.params)), cause.code);
  }
});

test('one task with an ordinary wait or a stopped triage keeps the line', async (t) => {
  for (const [stage, cause] of [
    ['held', { code: 'split_waiting', params: { n: 3 } }], ['triage', { code: 'waiting_pm', params: {} }],
    ['triage', { code: 'waiting_triage', params: {} }], ['triage', { code: 'triage_stopped', params: {} }], ['triage', null],
  ] as ['held' | 'triage', Cause | null][]) {
    const w = await world(t);
    w.task('triage', LIMIT);
    w.task(stage, cause);
    assert.deepEqual(await idle(w), nothing, `${stage} ${cause?.code}`);
  }
});

test('a triage job under way, a task the owner keeps and a stopped loop give no reason', async (t) => {
  const running = await world(t);
  const id = running.task('triage', LIMIT);
  running.s.db.prepare(`INSERT INTO jobs (id, kind, project_id, task_id, payload, state, created_at) VALUES ('j1','role','p1',?,'{"role_name":"pm"}','leased',?)`).run(id, T0);
  assert.deepEqual(await idle(running), nothing);

  const kept = await world(t);
  const own = kept.task('triage', LIMIT);
  kept.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(own);
  assert.deepEqual(await idle(kept), nothing);

  const stopped = await world(t);
  stopped.second();
  stopped.task('triage', LIMIT);
  stopped.s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  assert.deepEqual(await idle(stopped), nothing);
});

test('a limit goes before an away computer; of two equal ones the longest wait is named', async (t) => {
  const w = await world(t);
  const other = w.second();
  const first = w.task('triage', null);
  const next = w.task('triage', LIMIT, 'p2');
  w.since(first, T0 - MIN);
  w.sleep();
  assert.deepEqual(await idle(w), limit);

  w.sleep(other);
  assert.deepEqual(await idle(w), both(w.away('Laptop')));
  w.since(next, T0 - 2 * MIN);
  assert.deepEqual(await idle(w), both(w.away('Desktop')));
});

test('with started work the line is as before', async (t) => {
  const w = await world(t);
  w.task('triage', LIMIT);
  addTask(w.s.db, 'N-9', 9, { stage: 'merging' });
  assert.deepEqual(await idle(w), nothing);
});

test('Ask gives the same reason', async (t) => {
  const w = await world(t);
  w.task('triage', null);
  w.sleep();
  const res = await w.s.call('GET', '/api/ask?q=waiting&since=0');
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const { lead, groups } = res.json as AskAnswer;
  const line = await idle(w);
  assert.deepEqual(line, both(w.away()));
  assert.deepEqual(both(lead), both(waitingLead(1)));
  assert.deepEqual(groups.map((g) => both(g.text)), [line]);
});
