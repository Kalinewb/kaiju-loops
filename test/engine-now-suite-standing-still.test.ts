// Now says while a project's full test run cannot be run: from the first failure until a run gives a result. Runs are
// handed out and reported through the engine's own claim and finish; the clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { NOT_RUN_REST_MS } from '../server/engine/batch.ts';
import { claimWork, localTime } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const LEASE_MS = 120_000;
const DETAIL = 'A test command could not start: npm was not found';
const NOT_RUN = { result: { outcome: 'not_run' as const, detail: DETAIL } };
const GREEN = { result: { outcome: 'green' as const } };
const RED = { result: { outcome: 'red' as const, failures: [{ cmd: 'npm test', expect: 'exit0', exit: 1 }] } };

async function world(t: TestContext, o: { red?: boolean } = {}) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  s.db.prepare("UPDATE loops SET batch_merges=1 WHERE project_id='p1'").run();
  if (o.red) s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 500);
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
  const published = () => ctx.seen.filter((x) => x.topic === 'events').length;
  const now = async (query = '') => {
    const r = await s.call('GET', `/api/now?since=0${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as NowAnswer;
  };
  return { s, c, ctx, m, merge, take, finish, run, lose, rest, published, now };
}

const statusAt = (since: number, now: number) => words('suite_standing_still', { project: 'Notch', since: localTime(since, now) });

test('after a run that could not run, the project is named with the time, and the reason is only technical', async (t) => {
  const w = await world(t);
  assert.ok(!('untested' in await w.now()));
  const since = w.run(NOT_RUN);
  const { untested, red } = await w.now();
  assert.deepEqual(red, []);
  assert.equal(untested?.length, 1);
  const [line] = untested!;
  assert.equal(line!.projectName, 'Notch');
  const at = localTime(since, w.c.now);
  assert.equal(line!.status.tech, `main line not tested since ${at}: the full test run could not be run`);
  assert.equal(line!.status.plain, `Notch: the full test run on the main line has not worked since ${at}, so nobody knows whether everything still works together.`);
  assert.equal(line!.why.tech, `full test run on the main line not run: ${DETAIL}`);
  assert.equal(line!.why.plain, words('batch_not_run', { project: 'Notch' }).plain);
  assert.doesNotMatch(line!.why.plain + line!.status.plain, /npm/);
});

test('a second failure and a new try under way keep the time of the first', async (t) => {
  const w = await world(t);
  const since = w.run(NOT_RUN);
  w.rest();
  w.run(NOT_RUN);
  const check = async () => {
    const [line] = (await w.now()).untested!;
    assert.equal(line!.status.plain, statusAt(since, w.c.now).plain);
    assert.equal(line!.why.tech, `full test run on the main line not run: ${DETAIL}`);
  };
  await check();
  w.rest();
  w.take();
  await check();
});

for (const [name, req, red] of [['green', GREEN, false], ['red', RED, false], ['green on a red main line', GREEN, true], ['red on a red main line', RED, true]] as const) {
  test(`a ${name} result takes the line away, and the screens are told`, async (t) => {
    const w = await world(t, { red });
    w.run(NOT_RUN);
    w.rest();
    const job = w.take();
    const before = w.published();
    w.finish(job.id, req);
    assert.ok(w.published() > before);
    assert.ok(!('untested' in await w.now()));
  });
}

test('a green run with no stand-still before it, on a main line that is not red, tells the screens nothing', async (t) => {
  const w = await world(t);
  const job = w.take();
  const before = w.published();
  w.finish(job.id, GREEN);
  assert.equal(w.published(), before);
});

test('one lost run shows nothing, three in a row do, with the time of the first', async (t) => {
  const w = await world(t);
  const since = w.lose();
  assert.ok(!('untested' in await w.now()));
  w.lose();
  assert.ok(!('untested' in await w.now()));
  w.lose();
  const [line] = (await w.now()).untested!;
  assert.equal(line!.status.plain, statusAt(since, w.c.now).plain);
  assert.equal(line!.why.tech, words('batch_lost_often', { project: 'Notch' }).tech);
  assert.equal(line!.why.plain, words('batch_lost_often', { project: 'Notch' }).plain);
  w.rest();
  const job = w.take();
  const before = w.published();
  w.finish(job.id, GREEN);
  assert.ok(w.published() > before);
  assert.ok(!('untested' in await w.now()));
});

test('a reason recorded before the stand-still began is not used', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.rest();
  w.run(GREEN);
  w.c.tick();
  w.merge();
  // Runs that record nothing in the history: a row with a finished job and no event.
  const at = w.c.tick();
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at) VALUES ('b9','p1','sha9',?,?)").run(at, at);
  const id = createJob(w.s.db, { kind: 'batch', projectId: 'p1', machineId: w.m.machine_id, payload: { kind: 'batch', batch_id: 'b9' } as any }, at);
  w.s.db.prepare("UPDATE jobs SET state='failed' WHERE id=?").run(id);
  const [line] = (await w.now()).untested!;
  assert.equal(line!.why.tech, words('batch_not_run', { project: 'Notch' }).tech);
});

test('a chosen project shows only its own, and a project whose loops are stopped shows none', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(w.m.machine_id, T0);
  w.s.db.prepare("INSERT INTO loops (project_id, state) VALUES ('p2','running')").run();
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at) VALUES ('b2','p2','sha',?,?)").run(T0, w.c.now);
  const id = createJob(w.s.db, { kind: 'batch', projectId: 'p2', machineId: w.m.machine_id, payload: { kind: 'batch', batch_id: 'b2' } as any }, T0);
  w.s.db.prepare("UPDATE jobs SET state='done' WHERE id=?").run(id);
  const names = async (query = '') => (await w.now(query)).untested?.map((u) => u.projectName);
  assert.deepEqual(await names(), ['Notch', 'Other']);
  assert.deepEqual(await names('&project=p1'), ['Notch']);
  assert.deepEqual(await names('&project=p2'), ['Other']);
  w.s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  assert.deepEqual(await names(), ['Other']);
  assert.ok(!('untested' in await w.now('&project=p1')));
});

test('reading writes nothing', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  const changes = () => (w.s.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  await w.now();
  const before = changes();
  await w.now();
  assert.equal(changes(), before);
});
