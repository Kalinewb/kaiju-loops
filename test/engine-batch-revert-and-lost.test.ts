// The commit that takes a breaking change out stays the one to test until a run on it has a result, also after a run
// that could not run or was lost. A whole-suite run that is lost three times in a row (the computer stops answering
// during each) rests 30 minutes before every further try, and the project's history says so once. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NOT_RUN_REST_MS, isBatchDue } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const NOT_RUN = { result: { outcome: 'not_run' as const, detail: 'npm was not found' } };
const ERROR = { error: 'spawn git ENOENT' };
const GREEN = { result: { outcome: 'green' as const } };
const RED_ENDED = T0 - MIN;

/** A project with one merged task and a whole suite; with `revert`, a red main line whose change was taken back out. */
function world(o: { revert?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  s.db.prepare("UPDATE loops SET batch_merges=1 WHERE project_id='p1'").run();
  let seq = 1;
  const merge = (at = c.now) => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(at, `sha${seq}`, id);
    return `sha${seq}`;
  };
  merge(T0 - 3600_000);
  if (o.revert) {
    s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 3600_000);
    s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at, result, failures, revert_sha) VALUES ('b1','p1','sha-red',?,?,'red','[]','sha-revert')")
      .run(T0 - 2 * MIN, RED_ENDED);
  }
  // Only the test slot is asked for, so that nothing but the suite (or a task's checks) can be handed out.
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 0, free_test_slots: 1 });
  /** Claims the suite, which must be handed out. */
  const take = () => {
    const job = claim();
    assert.equal(job?.payload.kind, 'batch', 'the whole suite is handed out');
    return job!;
  };
  const sha = (job: ReturnType<typeof take>) => (job.payload as any).sha;
  /** Claims the suite and ends it as `req` says. */
  const run = (req: typeof NOT_RUN | typeof ERROR | typeof GREEN) => {
    const job = take();
    c.tick();
    finishWork(ctx, m.machine_id, job.id, req);
    return job;
  };
  /** The computer stops answering during the run that was just claimed. */
  const goQuiet = () => {
    c.tick(ctx.leaseMs + 1000);
    assert.equal(expireLeases(ctx).length, 1);
  };
  /** Claims the suite and loses it. */
  const lose = () => { const job = take(); goQuiet(); return job; };
  /** No run is due or handed out at `at`. */
  const none = (at: number) => {
    c.now = at;
    assert.equal(isBatchDue(s.db, 'p1', at), false);
    assert.equal(claim(), null);
  };
  const events = () => all<any>(s.db, "SELECT * FROM events WHERE text_code='batch_lost_often' ORDER BY at, rowid");
  const red = () => one<any>(s.db, "SELECT red_since FROM projects WHERE id='p1'").red_since;
  return { s, c, ctx, m, merge, claim, take, sha, run, goQuiet, lose, none, events, red };
}

for (const [name, req] of [['ends as not run', NOT_RUN], ['ends with an error', ERROR]] as const) {
  test(`a run on the revert commit that ${name} is followed 30 minutes later by another, and green ends the red line`, (t) => {
    const w = world({ revert: true }); t.after(w.s.close);
    assert.equal(w.sha(w.run(req)), 'sha-revert');
    const ended = w.c.now;
    w.none(ended);
    w.none(ended + NOT_RUN_REST_MS - 1);
    w.c.now = ended + NOT_RUN_REST_MS;
    assert.equal(w.sha(w.run(GREEN)), 'sha-revert');
    assert.equal(w.red(), null);
  });
}

test('a lost run on the revert commit is offered again at once', (t) => {
  const w = world({ revert: true }); t.after(w.s.close);
  assert.equal(w.sha(w.lose()), 'sha-revert');
  assert.notEqual(w.red(), null);
  assert.equal(w.sha(w.run(GREEN)), 'sha-revert');
  assert.equal(w.red(), null);
});

test('a task merged after a run that could not run, or was lost, makes its commit the one tested', (t) => {
  const w = world({ revert: true }); t.after(w.s.close);
  w.run(NOT_RUN);
  const first = w.merge(w.c.tick());
  w.c.tick(NOT_RUN_REST_MS);
  assert.equal(w.sha(w.lose()), first);
  const second = w.merge(w.c.tick());
  assert.equal(w.sha(w.take()), second);
});

test('the third lost run in a row rests 30 minutes and is written in the history once, and so does each later one', (t) => {
  const w = world(); t.after(w.s.close);
  w.lose();
  assert.deepEqual(w.events(), []);
  w.lose();
  assert.deepEqual(w.events(), []);
  const job = w.take();
  w.ctx.seen.length = 0;
  w.goQuiet();
  const ended = w.c.now;

  const events = w.events();
  assert.equal(events.length, 1);
  const e = events[0];
  assert.equal(e.kind, 'red');
  assert.equal(e.project_id, 'p1');
  assert.equal(e.task_id, null);
  assert.equal(e.at, ended);
  assert.equal(e.text_tech, 'full test run on the main line lost 3 times in a row: the machine stopped answering during each of them');
  assert.equal(e.text_plain, 'Notch: the computer stopped answering during the full test run on the main line, 3 times in a row. It is tried again every 30 minutes.');
  assert.equal(JSON.parse(e.data).batch_id, (job.payload as any).batch_id);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'events' && m.project === 'N'), 'the screens are told');

  w.none(ended);
  w.none(ended + MIN);
  w.merge();
  w.none(ended + 2 * MIN);
  w.none(ended + NOT_RUN_REST_MS - 1);

  w.c.now = ended + NOT_RUN_REST_MS;
  w.lose();
  const again = w.c.now;
  w.none(again);
  w.none(again + NOT_RUN_REST_MS - 1);
  assert.equal(w.events().length, 1, 'a fourth in the same row writes none');
  w.c.now = again + NOT_RUN_REST_MS;
  w.take();
});

test('a third lost run that is found by a claim, not by the sweep, is written and rests too', (t) => {
  const w = world(); t.after(w.s.close);
  w.lose();
  w.lose();
  const job = w.take();
  w.s.db.prepare("UPDATE jobs SET state='lost', lease_until=NULL WHERE id=?").run(job.id);
  w.ctx.seen.length = 0;
  w.none(w.c.tick());
  assert.equal(w.events().length, 1);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'events' && m.project === 'N'), 'the screens are told');
});

for (const [name, between] of [['a run with a result', GREEN], ['a run that could not run', NOT_RUN]] as const) {
  test(`${name} between lost runs starts the count anew`, (t) => {
    const w = world(); t.after(w.s.close);
    w.lose();
    w.lose();
    w.run(between);
    w.c.tick(NOT_RUN_REST_MS);
    w.merge();
    w.lose();
    w.lose();
    assert.deepEqual(w.events(), []);
    w.lose();
    assert.equal(w.events().length, 1);
    w.none(w.c.now);
    w.c.tick(NOT_RUN_REST_MS);
    w.run(between);
    w.c.tick(NOT_RUN_REST_MS);
    w.merge();
    w.lose();
    w.lose();
    w.lose();
    assert.equal(w.events().length, 2, 'a new row is written again');
  });
}

test("a task's own checks get the test slot while the suite rests", (t) => {
  const w = world(); t.after(w.s.close);
  w.lose();
  w.lose();
  w.lose();
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, payload, state, created_at) VALUES ('c1','checks','p1',?,'{\"kind\":\"checks\"}','queued',?)").run(w.m.machine_id, w.c.now);
  assert.equal(w.claim()!.id, 'c1');
});

test('lost runs of another project do not count', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(w.m.machine_id, T0);
  for (const i of [1, 2, 3]) {
    w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at) VALUES (?,'p2','other',?,?)").run(`o${i}`, T0 + i, T0 + i);
    w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at) VALUES (?,'batch','p2',?,'lost',?)").run(`j${i}`, JSON.stringify({ batch_id: `o${i}` }), T0 + i);
  }
  w.c.tick();
  w.lose();
  w.lose();
  assert.deepEqual(w.events(), []);
  assert.equal(isBatchDue(w.s.db, 'p1', w.c.now), true);
  w.take();
});
