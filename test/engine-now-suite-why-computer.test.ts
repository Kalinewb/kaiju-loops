// The reason under Now's 'main line not tested' when no try can start: no computer chosen, no whole-project checks left,
// or the computer asleep. Runs are handed out and reported through the engine's own claim and finish; the clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { NOT_RUN_REST_MS } from '../server/engine/batch.ts';
import { claimWork, localTime } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { heartbeat } from '../server/engine/machines.ts';
import { finishWork } from '../server/engine/report.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const LEASE_MS = 120_000;
const DETAIL = 'A test command could not start: npm was not found';
const NOT_RUN = { result: { outcome: 'not_run' as const, detail: DETAIL } };

async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  s.db.prepare("UPDATE loops SET batch_merges=1 WHERE project_id='p1'").run();
  let seq = 1;
  const merge = () => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(c.now, `sha${seq}`, id);
  };
  merge();
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 0, free_test_slots: 1 });
  const take = () => { const job = claim()!; assert.equal(job?.payload.kind, 'batch'); return job; };
  const finish = (jobId: string, req: any) => { c.tick(); finishWork(ctx, m.machine_id, jobId, req); };
  /** Claims the suite and ends it as `req` says; returns when it ended. */
  const run = (req: any) => { finish(take().id, req); return c.now; };
  /** Claims the suite and lets its lease run out; returns when that was seen. */
  const lose = () => { take(); c.tick(LEASE_MS + 1000); assert.equal(expireLeases(ctx).length, 1);
    s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(m.machine_id); return c.now; };
  const rest = () => c.tick(NOT_RUN_REST_MS);
  const now = async (query = '') => {
    const r = await s.call('GET', `/api/now?since=0${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as NowAnswer;
  };
  /** Marks the computer (p1's, unless named) as in `state`, as a lost or a returned one is. */
  const setMachine = (state: string, id: string = m.machine_id) => s.db.prepare('UPDATE machines SET state=? WHERE id=?').run(state, id);
  const checks = (full: string[]) => s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full }));
  const beat = () => heartbeat(s.db, m.machine_id, [], c.now, LEASE_MS);
  return { s, c, ctx, m, take, claim, run, lose, rest, now, setMachine, checks, beat };
}

type World = Awaited<ReturnType<typeof world>>;

/** Now's only line, after checking that no plain text holds a command or an id. */
const line = async (w: World, query = '') => {
  const lines = (await w.now(query)).untested!;
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0]!.why.plain + lines[0]!.status.plain, /npm|N-\d|p[12]\b|batch|check_config|machine_id|sha\d|[0-9a-f]{8}-/);
  return lines[0]!;
};
const recordedTech = `full test run on the main line not run: ${DETAIL}`;
const recordedPlain = words('batch_not_run', { project: 'Notch' }).plain;
const noCommand = words('suite_no_command', { project: 'Notch' });
const noMachine = words('loop_running_no_machine');
const going = words('suite_next_try', { project: 'Notch', going: true }).plain;
const due = words('suite_next_try', { project: 'Notch', going: false }).plain;
const away = (w: World, id: string = w.m.machine_id) => {
  const m = w.s.db.prepare('SELECT name, last_seen_at AS seen FROM machines WHERE id=?').get(id) as { name: string; seen: number };
  return words('waiting_machine_away', { machineName: m.name, since: localTime(m.seen, w.c.now) });
};
const changes = (w: World) => (w.s.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

test('a sleeping computer is named with the time, and after a heartbeat the earlier reason is back', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.setMachine('asleep');
  const l = await line(w);
  assert.equal(l.why.plain, away(w).plain);
  assert.match(l.why.plain, /"Laptop".*has not answered since /);
  assert.doesNotMatch(l.why.plain, /30 minutes|as soon as/);
  assert.equal(l.why.tech, `${away(w).tech} · ${recordedTech}`);
  w.beat();
  const back = await line(w);
  assert.equal(back.why.plain, recordedPlain);
  assert.equal(back.why.tech, recordedTech);
  w.rest();
  assert.equal((await line(w)).why.plain, due);
});

test('a run left open on a computer that went to sleep is not said to be tried now', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.rest();
  w.take();
  assert.equal((await line(w)).why.plain, going);
  w.setMachine('asleep');
  const l = await line(w);
  assert.equal(l.why.plain, away(w).plain);
  assert.doesNotMatch(l.why.plain, /being tried again now/);
});

test('with no computer chosen the reason says so', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.s.db.prepare("UPDATE projects SET machine_id=NULL WHERE id='p1'").run();
  const l = await line(w);
  assert.equal(l.why.plain, noMachine.plain);
  assert.equal(l.why.tech, `${noMachine.tech} · ${recordedTech}`);
});

test('with the whole-project checks removed the reason says where to add them, and no run is handed out', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.checks([]);
  const check = async () => {
    const l = await line(w);
    assert.equal(l.why.plain, noCommand.plain);
    assert.match(l.why.plain, /"How it is tested".*"Advanced"/);
    assert.equal(l.why.tech, `${noCommand.tech} · ${recordedTech}`);
  };
  await check();
  w.rest();
  await check();
  assert.equal(w.claim(), null);
  w.setMachine('asleep');
  await check();
  w.setMachine('ready');
  w.checks(['npm test']);
  assert.equal((await line(w)).why.plain, due);
});

test('a run that is going when the checks are removed is said to be tried', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.rest();
  w.take();
  w.checks([]);
  assert.equal((await line(w)).why.plain, going);
});

test('a computer that never said hello changes nothing', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  const before = (await line(w)).why;
  w.setMachine('offline');
  assert.deepEqual((await line(w)).why, before);
});

test('two projects on two computers each speak of their own', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  const other = joinMachine(w.s.db, 'Server').machine_id;
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, check_config) VALUES ('p2','O','Other',?,'development',?,?)")
    .run(other, T0, JSON.stringify({ full: ['npm test'] }));
  w.s.db.prepare("INSERT INTO loops (project_id, state) VALUES ('p2','running')").run();
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at) VALUES ('b2','p2','sha',?,?)").run(T0, w.c.now);
  const id = createJob(w.s.db, { kind: 'batch', projectId: 'p2', machineId: other, payload: { kind: 'batch', batch_id: 'b2' } as any }, T0);
  w.s.db.prepare("UPDATE jobs SET state='done' WHERE id=?").run(id);
  w.setMachine('asleep', other);
  const second = async () => (await line(w, '&project=p2')).why.plain;
  assert.equal((await line(w, '&project=p1')).why.plain, recordedPlain);
  assert.equal(await second(), away(w, other).plain);
  assert.match(await second(), /"Server"/);
  w.setMachine('asleep');
  w.setMachine('ready', other);
  assert.match((await line(w, '&project=p1')).why.plain, /"Laptop"/);
  assert.doesNotMatch(await second(), /Laptop|Server/);
  assert.deepEqual((await w.now()).untested!.map((u) => u.projectName), ['Notch', 'Other']);
});

test('reading writes nothing while no try can start', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  const check = async () => {
    await w.now();
    const before = changes(w);
    await w.now();
    assert.equal(changes(w), before);
  };
  w.setMachine('asleep');
  await check();
  w.checks([]);
  await check();
  w.s.db.prepare("UPDATE projects SET machine_id=NULL WHERE id='p1'").run();
  await check();
});
