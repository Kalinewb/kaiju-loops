// The server half of the batch run: a due project's whole suite is handed to a machine as one job, and what it reports
// turns the main line red or green. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isBatchDue } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { DEFAULT_CHECK_TIMEOUT_S } from '../server/engine/payload.ts';
import { HttpError } from '../server/http/errors.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const FULL = [{ cmd: 'npm test', expect: 'exit0' }, 'npm run lint'];

function world(o: { full?: unknown[] | null; loop?: boolean; merges?: number } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: o.loop });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  if (o.full !== null) s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: o.full ?? FULL, timeout_s: 90 }));
  for (let i = 0; i < (o.merges ?? 2); i++) {
    const id = `N-${i + 2}`;
    addTask(s.db, id, i + 2, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(T0 - 1000 * (10 - i), `sha${i}`, id);
  }
  const claim = (slots = 1) => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: slots });
  const finish = (jobId: string, req: any) => finishWork(ctx, m.machine_id, jobId, req);
  const rows = () => all<any>(s.db, 'SELECT * FROM batches');
  const project = () => one<any>(s.db, "SELECT * FROM projects WHERE id='p1'");
  const repairs = () => all<any>(s.db, "SELECT * FROM tasks WHERE kind='repair'");
  return { s, m, c, ctx, claim, finish, rows, project, repairs };
}
const RED = { result: { outcome: 'red', failures: [{ cmd: 'npm test', expect: 'exit0', exit: 1 }, { cmd: 'npm run lint', expect: 'exit0', exit: 2 }] } };

test('a due project gives one batch job with the latest merged commit and the full commands, and the row is started', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'batch');
  const p = job.payload as any;
  assert.equal(p.sha, 'sha1');
  assert.deepEqual(p.checks, [{ cmd: 'npm test', expect: 'exit0' }, { cmd: 'npm run lint', expect: 'exit0' }]);
  assert.equal(p.timeout_s, 90);
  assert.equal(p.project.key, 'N');
  const rows = w.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, p.batch_id);
  assert.equal(rows[0].sha, 'sha1');
  assert.equal(rows[0].started_at, T0);
  const j = one<any>(w.s.db, 'SELECT * FROM jobs WHERE id=?', job.id);
  assert.equal(j.kind, 'batch'); assert.equal(j.state, 'leased'); assert.equal(j.task_id, null); assert.equal(j.attempt_id, null);
  assert.equal(w.claim(), null, 'a second claim while it runs gives none');
  assert.equal(w.rows().length, 1);
});

test('the timeout is the default when check_config names none', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['make'] }));
  assert.equal((w.claim()!.payload as any).timeout_s, DEFAULT_CHECK_TIMEOUT_S);
});

test('a project that is not due, has no full commands, no merged task, or no running loop gives none and no row', (t) => {
  for (const o of [{ merges: 0 }, { full: [] as unknown[] }, { full: null }, { loop: false }]) {
    const w = world(o);
    assert.equal(w.claim(), null, JSON.stringify(o));
    assert.equal(w.rows().length, 0);
    w.s.close();
  }
  // not due: a green run on the latest merge and nothing merged since
  const w = world({ merges: 1 }); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at, result, failures) VALUES ('b0','p1','sha0',?,?,'green','[]')").run(T0 - 500, T0 - 400);
  assert.equal(isBatchDue(w.s.db, 'p1', T0), false);
  assert.equal(w.claim(), null);
  assert.equal(w.rows().length, 1);
});

test('no free test slot gives none, on the runner side and on the machine side', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim(0), null);
  assert.equal(w.rows().length, 0);
  w.s.db.prepare('UPDATE machines SET test_slots=1').run();
  const job = w.claim()!;
  assert.ok(job);
  // a leased batch takes the one test slot: nothing else that tests is handed out
  w.s.db.prepare("UPDATE batches SET ended_at=NULL").run();
  w.s.db.prepare("DELETE FROM batches").run();
  assert.equal(w.claim(), null);
});

test('a queued checks job goes first: no batch is offered while one is waiting', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, payload, state, created_at) VALUES ('c1','checks','p1',?,'{\"kind\":\"checks\"}','queued',?)").run(w.m.machine_id, T0);
  assert.equal(w.claim()!.id, 'c1');
  assert.equal(w.rows().length, 0);
  w.s.db.prepare("UPDATE jobs SET state='done' WHERE id='c1'").run();
  assert.equal(w.claim()!.payload.kind, 'batch');
});

test('red: red_since, the red wording and one repair task whose checks are the failing commands', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.c.tick(5000);
  assert.deepEqual(w.finish(job.id, RED), { ok: true, ignored: false });
  const p = w.project();
  assert.equal(p.red_since, w.c.now);
  assert.ok(p.red_code && p.red_tech && p.red_plain);
  assert.match(p.red_plain, /Notch/);
  const repairs = w.repairs();
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0].stage, 'ready');
  assert.deepEqual(JSON.parse(repairs[0].checks), [{ cmd: 'npm test', expect: 'exit0' }, { cmd: 'npm run lint', expect: 'exit0' }]);
  assert.equal(one<any>(w.s.db, "SELECT count(*) AS n FROM events WHERE kind='red'").n, 1);
  const b = w.rows()[0];
  assert.equal(b.result, 'red'); assert.equal(b.ended_at, w.c.now);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'tasks') && w.ctx.seen.some((m) => m.topic === 'events'));
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, 'done');
});

test('a green finish after a red one clears red_since', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim()!.id, RED);
  assert.ok(w.project().red_since);
  w.s.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, merged_sha='sha9' WHERE kind='repair'").run(T0 + 1000);
  w.c.tick(1000);
  const job = w.claim()!;
  assert.equal((job.payload as any).sha, 'sha9');
  w.ctx.seen.length = 0;
  w.finish(job.id, { result: { outcome: 'green' } });
  assert.equal(w.project().red_since, null);
  assert.equal(one<any>(w.s.db, "SELECT count(*) AS n FROM events WHERE kind='green'").n, 1);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'events'));
});

test('a not_run result and an error finish end the row with no result, so a run is due again after a rest', (t) => {
  for (const req of [{ result: { outcome: 'not_run', detail: 'no space' } }, { error: 'the machine failed' }]) {
    const w = world();
    const job = w.claim()!;
    w.finish(job.id, req);
    const b = w.rows()[0];
    assert.notEqual(b.ended_at, null);
    assert.equal(b.result, null);
    assert.equal(w.project().red_since, null);
    assert.equal(w.repairs().length, 0);
    assert.equal(isBatchDue(w.s.db, 'p1', w.c.now), false);
    assert.equal(isBatchDue(w.s.db, 'p1', w.c.now + 30 * 60_000), true);
    assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, req.error ? 'failed' : 'done');
    w.s.close();
  }
});

test('finishing the same job twice changes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.finish(job.id, RED);
  const before = [w.project(), w.rows(), w.repairs(), all(w.s.db, 'SELECT id FROM events')];
  w.c.tick(9000);
  assert.deepEqual(w.finish(job.id, RED), { ok: true, ignored: true });
  assert.deepEqual(w.finish(job.id, { result: { outcome: 'green' } }), { ok: true, ignored: true });
  assert.deepEqual([w.project(), w.rows(), w.repairs(), all(w.s.db, 'SELECT id FROM events')], before);
});

test('a red result that names no failing command is refused with a 400 and the job stays open', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  for (const result of [{ outcome: 'red' }, { outcome: 'red', failures: [] }]) {
    assert.throws(() => w.finish(job.id, { result }), (e: unknown) => e instanceof HttpError && e.status === 400);
  }
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, 'leased');
  assert.equal(w.rows()[0].ended_at, null);
  assert.equal(w.project().red_since, null);
});

test('a batch job whose lease ran out ends its row with no result, so the run is due again', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.s.db.prepare("UPDATE jobs SET state='lost', lease_until=NULL, ended_at=? WHERE id=?").run(w.c.now, job.id);
  assert.equal(w.claim(1)!.payload.kind, 'batch', 'the next claim hands out a new run');
  const rows = w.rows();
  assert.equal(rows.length, 2);
  const old = rows.find((r: any) => r.id === (job.payload as any).batch_id);
  assert.notEqual(old.ended_at, null); assert.equal(old.result, null);
  assert.equal(w.project().red_since, null);
});
