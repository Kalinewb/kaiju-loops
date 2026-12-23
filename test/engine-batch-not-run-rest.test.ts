// A whole-suite run that could not run says nothing about the code, and whatever stopped it is likely still there: the
// next one waits 30 minutes, and the project's history says why, once for each row of such runs. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NOT_RUN_REST_MS, isBatchDue } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const LEASE_MS = 120_000;
const DETAIL = 'A test command could not start: npm was not found';
const NOT_RUN = { result: { outcome: 'not_run' as const, detail: DETAIL } };
const ERROR = { error: 'spawn git ENOENT' };
const GREEN = { result: { outcome: 'green' as const } };

function world(o: { red?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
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
  // Only the test slot is asked for, so that nothing but the suite (or a task's checks) can be handed out.
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 0, free_test_slots: 1 });
  const finish = (jobId: string, req: any) => finishWork(ctx, m.machine_id, jobId, req);
  /** Claims the suite, which must be handed out, and ends it as `req` says. */
  const run = (req: any) => {
    const job = claim()!;
    assert.equal(job?.payload.kind, 'batch');
    c.tick();
    finish(job.id, req);
    return job;
  };
  const rows = () => all<any>(s.db, 'SELECT * FROM batches');
  const events = () => all<any>(s.db, "SELECT * FROM events WHERE text_code='batch_not_run' ORDER BY at, rowid");
  return { s, c, ctx, m, merge, claim, finish, run, rows, events };
}

for (const red of [false, true]) {
  for (const [name, req] of [['a not_run result', NOT_RUN], ['an error', ERROR]] as const) {
    test(`after ${name} no run starts for 30 minutes, also when a task merges (main line ${red ? 'red' : 'not red'})`, (t) => {
      const w = world({ red }); t.after(w.s.close);
      w.run(req);
      const ended = w.c.now;
      const none = (at: number) => {
        w.c.now = at;
        assert.equal(isBatchDue(w.s.db, 'p1', at), false);
        assert.equal(w.claim(), null);
        assert.equal(w.rows().length, 1);
      };
      none(ended);
      none(ended + MIN);
      w.merge();
      none(ended + 2 * MIN);
      none(ended + 29 * MIN);
      none(ended + NOT_RUN_REST_MS - 1);
      w.c.now = ended + NOT_RUN_REST_MS;
      assert.equal(NOT_RUN_REST_MS, 30 * MIN);
      assert.equal(w.claim()!.payload.kind, 'batch');
      assert.equal(w.rows().length, 2);
    });
  }
}

test('a lost lease is offered again at once and writes no such event', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.c.tick(LEASE_MS + 1000);
  assert.deepEqual(expireLeases(w.ctx).map((j) => j.id), [job.id]);
  assert.equal(w.claim()!.payload.kind, 'batch');
  assert.equal(w.rows().length, 2);
  assert.deepEqual(w.events(), []);
});

test('a run that has no job does not rest', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at) VALUES ('b0','p1','sha0',?,?)").run(T0 - 100, T0);
  assert.equal(isBatchDue(w.s.db, 'p1', T0), true);
});

test('the first run that cannot run writes one event, the next in a row none, and one after a green run writes again', (t) => {
  const w = world(); t.after(w.s.close);
  w.ctx.seen.length = 0;
  const first = w.run(NOT_RUN);
  let events = w.events();
  assert.equal(events.length, 1);
  const e = events[0];
  assert.equal(e.kind, 'red');
  assert.equal(e.task_id, null);
  assert.equal(e.project_id, 'p1');
  assert.equal(e.at, w.c.now);
  assert.equal(e.text_tech, `full test run on the main line not run: ${DETAIL}`);
  assert.equal(e.text_plain, 'Notch: the full test run on the main line could not be run, so it says nothing about the code. It is tried again every 30 minutes.');
  assert.equal(JSON.parse(e.data).batch_id, (first.payload as any).batch_id);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'events'), 'the screens are told');

  w.c.tick(NOT_RUN_REST_MS);
  w.ctx.seen.length = 0;
  w.run(ERROR);
  assert.equal(w.events().length, 1, 'a second in a row writes none');
  assert.ok(!w.ctx.seen.some((m) => m.topic === 'events'));

  w.c.tick(NOT_RUN_REST_MS);
  w.run(GREEN);
  assert.equal(w.events().length, 1);

  w.c.tick();
  w.merge();
  w.run(ERROR);
  events = w.events();
  assert.equal(events.length, 2);
  assert.equal(events[1].text_tech, `full test run on the main line not run: ${ERROR.error}`);
  assert.equal(events[1].text_plain, words('batch_not_run', { project: 'Notch' }).plain);
  assert.doesNotMatch(events[1].text_plain, /spawn|git|ENOENT/);
});

test('a task\'s own checks still get the test slot during the rest', (t) => {
  const w = world(); t.after(w.s.close);
  w.run(NOT_RUN);
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, payload, state, created_at) VALUES ('c1','checks','p1',?,'{\"kind\":\"checks\"}','queued',?)").run(w.m.machine_id, w.c.now);
  assert.equal(w.claim()!.id, 'c1');
  assert.equal(one<any>(w.s.db, "SELECT state FROM jobs WHERE id='c1'").state, 'leased');
  assert.equal(w.rows().length, 1);
});
