// The reason under Now's 'main line not tested' says what happens next: during the rest the recorded one with its 30
// minutes, otherwise that a try is under way or starts as soon as there is room. The technical status names what failed.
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
  return { s, c, claim, take, run, lose, rest, now };
}

const recordedNotRun = words('batch_not_run', { project: 'Notch' });
const lostOften = words('batch_lost_often', { project: 'Notch' });
const next = (going: boolean) => words('suite_next_try', { project: 'Notch', going }).plain;
const FIRST = 'Notch: the last full test runs gave no result, which says nothing about the code.';

type World = Awaited<ReturnType<typeof world>>;
const line = async (w: World) => {
  const [l] = (await w.now()).untested!;
  // No plain text holds a command or an id.
  assert.doesNotMatch(l!.why.plain + l!.status.plain, /npm|N-\d|p1|batch|sha\d|[0-9a-f]{8}-/);
  return l!;
};
const statusTech = (w: World, since: number, rest: string) => `main line not tested since ${localTime(since, w.c.now)}: ${rest}`;
const NOT_RUN_TECH = 'the full test run could not be run';

test('right after a run that could not run, the reason is the recorded one with the 30 minutes', async (t) => {
  const w = await world(t);
  const since = w.run(NOT_RUN);
  const l = await line(w);
  assert.equal(l.why.plain, recordedNotRun.plain);
  assert.match(l.why.plain, /every 30 minutes/);
  assert.equal(l.status.tech, statusTech(w, since, NOT_RUN_TECH));
});

test('after one lost run the reason names the next free moment, a run is handed out at once, and then it is being tried', async (t) => {
  const w = await world(t);
  const since = w.run(NOT_RUN);
  w.rest();
  w.lose();
  const waiting = await line(w);
  assert.equal(waiting.why.plain, `${FIRST} The next try starts as soon as the computer has room for it.`);
  assert.equal(waiting.why.plain, next(false));
  assert.equal(waiting.why.tech, `full test run on the main line not run: ${DETAIL}`);
  assert.equal(waiting.status.tech, statusTech(w, since, 'the full test run could not be run, or the machine stopped answering during it'));

  assert.equal(w.claim()?.payload.kind, 'batch');
  const going = await line(w);
  assert.equal(going.why.plain, `${FIRST} The tests are being tried again now.`);
  assert.equal(going.why.plain, next(true));
  assert.equal(going.why.tech, `full test run on the main line not run: ${DETAIL}`);
});

test('after three lost runs the recorded reason stands during the rest, then the next free moment', async (t) => {
  const w = await world(t);
  const since = w.lose();
  w.lose();
  w.lose();
  const resting = await line(w);
  assert.equal(resting.why.plain, lostOften.plain);
  assert.match(resting.why.plain, /every 30 minutes/);
  assert.equal(resting.status.tech, statusTech(w, since, 'the machine stopped answering during the full test runs'));
  assert.equal(resting.status.plain, words('suite_standing_still', { project: 'Notch', since: localTime(since, w.c.now) }).plain);
  w.rest();
  const over = await line(w);
  assert.equal(over.why.plain, next(false));
  assert.equal(over.why.tech, lostOften.tech);
});

test('runs that only could not run keep the status as it was', async (t) => {
  const w = await world(t);
  const since = w.run(NOT_RUN);
  w.rest();
  w.run(NOT_RUN);
  assert.equal((await line(w)).status.tech, statusTech(w, since, NOT_RUN_TECH));
});

test('reading writes nothing, also without a rest and with a run open', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.rest();
  const changes = () => (w.s.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const check = async () => {
    await w.now();
    const before = changes();
    await w.now();
    assert.equal(changes(), before);
  };
  await check();
  w.take();
  await check();
});
