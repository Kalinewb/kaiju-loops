// Once a project's full test run stands still, Now says so until a run gives a result, whatever the later runs do. Runs
// are handed out and reported through the engine's own claim and finish; the clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { NOT_RUN_REST_MS } from '../server/engine/batch.ts';
import { claimWork, localTime } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const LEASE_MS = 120_000;
const NOT_RUN = { result: { outcome: 'not_run' as const, detail: 'A test command could not start: npm was not found' } };
const GREEN = { result: { outcome: 'green' as const } };
const RED = { result: { outcome: 'red' as const, failures: [{ cmd: 'npm test', expect: 'exit0', exit: 1 }] } };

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
  const lose = () => { take(); c.tick(LEASE_MS + 1000); assert.equal(expireLeases(ctx).length, 1); return c.now; };
  /** An ended run with no result and no job. */
  const jobless = () => {
    const at = c.tick();
    s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at) VALUES (?, 'p1', 'sha2', ?, ?)").run(`jobless${at}`, at, at);
  };
  const rest = () => c.tick(NOT_RUN_REST_MS);
  const published = () => ctx.seen.filter((x) => x.topic === 'events').length;
  const untested = async () => {
    const r = await s.call('GET', '/api/now?since=0');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).untested;
  };
  const nothing = async () => assert.equal(await untested(), undefined);
  const named = async (since: number) => {
    const lines = await untested();
    assert.deepEqual(lines?.map((l) => l.projectName), ['Notch']);
    assert.equal(lines![0]!.status.plain, words('suite_standing_still', { project: 'Notch', since: localTime(since, c.now) }).plain);
  };
  return { c, merge, claim, take, finish, run, lose, jobless, rest, published, nothing, named };
}

test('after a run that could not run, one or two lost runs keep the line and the time of the first', async (t) => {
  const w = await world(t);
  const since = w.run(NOT_RUN);
  w.rest();
  w.lose();
  await w.named(since);
  w.lose();
  await w.named(since);
});

test('a run that could not run between two lost runs keeps the time of the first lost run', async (t) => {
  const w = await world(t);
  const since = w.lose();
  await w.nothing();
  w.run(NOT_RUN);
  await w.named(since);
  w.rest();
  w.lose();
  await w.named(since);
});

test('after three lost runs, a run with no job and a try under way keep the line', async (t) => {
  const w = await world(t);
  const since = w.lose();
  w.lose();
  w.lose();
  await w.named(since);
  w.jobless();
  await w.named(since);
  w.rest();
  w.take();
  await w.named(since);
});

for (const [name, result] of [['green', GREEN], ['red', RED]] as const) {
  test(`a ${name} run takes the line away, and the screens are told`, async (t) => {
    const w = await world(t);
    w.run(NOT_RUN);
    w.rest();
    w.lose();
    const job = w.take();
    const before = w.published();
    w.finish(job.id, result);
    assert.ok(w.published() > before);
    await w.nothing();
  });
}

test('after a result, what came before it does not count: one lost run says nothing', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  w.rest();
  w.lose();
  w.run(GREEN);
  w.c.tick();
  w.merge();
  w.lose();
  await w.nothing();
});

test('one or two lost runs alone, and a run with no job alone, say nothing', async (t) => {
  const w = await world(t);
  w.jobless();
  await w.nothing();
  w.lose();
  await w.nothing();
  w.lose();
  await w.nothing();
});

test('a lost run after one that could not run does not rest: the next run is due at once', async (t) => {
  const w = await world(t);
  w.run(NOT_RUN);
  assert.equal(w.claim(), null);
  w.rest();
  w.lose();
  w.take();
});
