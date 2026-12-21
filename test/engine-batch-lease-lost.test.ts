// A machine that sleeps while it runs the whole suite: the sweep alone (no claim afterwards) ends the run as not run, so
// the whole suite is due again, and the main line's red state is left as it was. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isBatchDue } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { getJob } from '../server/engine/jobs.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const LEASE_MS = 120_000;

function world(red: boolean) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha='sha1' WHERE id='N-2'").run(T0 - 1000);
  if (red) s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 500);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  return { s, c, ctx, m, claim };
}

for (const red of [false, true]) {
  test(`a lost batch job ends its run as not run and the suite is due again (main line ${red ? 'red' : 'not red'})`, (t) => {
    const w = world(red); t.after(w.s.close);
    const before = one<any>(w.s.db, "SELECT red_since FROM projects WHERE id='p1'").red_since;
    const job = w.claim()!;
    assert.equal(job.payload.kind, 'batch');
    const rows = () => all<any>(w.s.db, 'SELECT * FROM batches');
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].ended_at, null);
    assert.equal(isBatchDue(w.s.db, 'p1', w.c.now), false);

    w.c.tick(LEASE_MS - 1000);
    assert.equal(expireLeases(w.ctx).length, 0);
    assert.equal(rows()[0].ended_at, null, 'before the lease ends the run is open');

    w.c.tick(2000);
    const lost = expireLeases(w.ctx);
    assert.deepEqual(lost.map((j) => j.id), [job.id]);
    assert.equal(getJob(w.s.db, job.id)!.state, 'lost');
    const b = rows()[0];
    assert.equal(b.ended_at, w.c.now);
    assert.equal(b.result, null);
    assert.equal(isBatchDue(w.s.db, 'p1', w.c.now), true);
    assert.equal(one<any>(w.s.db, "SELECT red_since FROM projects WHERE id='p1'").red_since, before);
    assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, 'asleep');

    const snapshot = JSON.stringify([rows(), all(w.s.db, 'SELECT * FROM jobs'), all(w.s.db, 'SELECT * FROM machines'), all(w.s.db, 'SELECT * FROM phases')]);
    assert.deepEqual(expireLeases(w.ctx), []);
    assert.equal(JSON.stringify([rows(), all(w.s.db, 'SELECT * FROM jobs'), all(w.s.db, 'SELECT * FROM machines'), all(w.s.db, 'SELECT * FROM phases')]), snapshot, 'a second sweep changes nothing');
  });
}

test('a lost checks job of an attempt still wakes its task as before', (t) => {
  const w = world(false); t.after(w.s.close);
  w.s.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-2'").run();
  w.s.db.prepare("UPDATE tasks SET merged_at=NULL, merged_sha=NULL WHERE id='N-2'").run();
  w.s.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
  const job = w.claim()!;
  assert.notEqual(job.payload.kind, 'batch');
  w.c.tick(LEASE_MS + 1000);
  expireLeases(w.ctx);
  assert.equal(getJob(w.s.db, job.id)!.state, 'lost');
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'lost'); assert.equal(a.counted, 0);
  assert.equal(one<any>(w.s.db, 'SELECT phase FROM phases WHERE ended_at IS NULL').phase, 'asleep');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
});
