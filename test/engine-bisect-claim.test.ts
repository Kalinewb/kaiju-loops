// The server half of the bisect: a red Maintained main line gets one bisect job, handed to a machine with a free test slot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import type { SeedOptions } from './helpers/engine.ts';

const FAILURES = [{ cmd: 'npm test', expect: 'exit0', exit: 1 }, { cmd: 'npm run lint', expect: 'bogus', exit: 2 }];

/** A project with merged tasks N-2 (sha0), N-3 and N-4 (both sha1), N-5 (sha2), whose whole suite was green on sha0 and red on sha2. */
function world(o: { stage?: SeedOptions['projectStage']; loop?: boolean; red?: boolean; fromSha?: string | null; testSlots?: number; otherMachine?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: o.loop, projectStage: o.stage ?? 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'], timeout_s: 90 }));
  s.db.prepare('UPDATE machines SET test_slots=? WHERE id=?').run(o.testSlots ?? 2, m.machine_id);
  ['sha0', 'sha1', 'sha1', 'sha2'].forEach((sha, i) => {
    const id = `N-${i + 2}`;
    addTask(s.db, id, i + 2, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(T0 - 1000 * (10 - i), sha, id);
  });
  if (o.otherMachine) {
    s.db.prepare("INSERT INTO machines (id, name, cores, mem_mb, state, last_seen_at, version, os) VALUES ('m2','Other',1,1,'offline',?,'1','linux')").run(T0);
    s.db.prepare("UPDATE projects SET machine_id='m2' WHERE id='p1'").run();
  }
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1','sha2',?,?,?,'red',?)")
    .run(o.fromSha === undefined ? 'sha0' : o.fromSha, T0 - 500, T0 - 400, JSON.stringify(FAILURES));
  if (o.red !== false) s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  const claim = (slots = 1) => claimWork(ctx, m.machine_id, { free_engineer_slots: 0, free_test_slots: slots });
  const jobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='bisect' ORDER BY created_at, id");
  return { s, m, c, ctx, claim, jobs };
}

test('a red maintained project hands out one bisect job with green, red, merged, checks and timeout', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'bisect');
  const p = job.payload as any;
  assert.equal(p.green, 'sha0');
  assert.equal(p.red, 'sha2');
  assert.deepEqual(p.merged, [
    { task_id: 'N-3', from: 'sha0', sha: 'sha1' }, { task_id: 'N-4', from: 'sha0', sha: 'sha1' }, { task_id: 'N-5', from: 'sha1', sha: 'sha2' },
  ]);
  assert.deepEqual(p.checks, [{ cmd: 'npm test', expect: 'exit0' }, { cmd: 'npm run lint', expect: 'exit0' }]);
  assert.equal(p.timeout_s, 90);
  assert.equal(p.project.key, 'N');
  const j = one<any>(w.s.db, 'SELECT * FROM jobs WHERE id=?', job.id);
  assert.equal(j.kind, 'bisect'); assert.equal(j.state, 'leased'); assert.equal(j.task_id, null); assert.equal(j.attempt_id, null); assert.equal(j.project_id, 'p1');
});

test('a development or prototype project, a stopped loop, a not-red project, another machine and no free slot get none', (t) => {
  const cases: [string, Parameters<typeof world>[0], number?][] = [
    ['development', { stage: 'development' }], ['prototype', { stage: 'prototype' }], ['stopped loop', { loop: false }],
    ['not red', { red: false }], ['other machine', { otherMachine: true }], ['no free slot', {}, 0],
  ];
  for (const [name, o, slots] of cases) {
    const w = world(o);
    assert.equal((w.claim(slots ?? 1)?.payload.kind as string) === 'bisect', false, name);
    assert.equal(w.jobs().length, 0, name);
    w.s.close();
  }
  void t;
});

test('no bisect job while a batch of the project is running', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at) VALUES ('b2','p1','sha2',?)").run(T0);
  // Its batch job is leased, so the run is not closed as lost when the claim starts.
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, payload, state, created_at, started_at, lease_until) VALUES ('jb','batch','p1',?,?,'leased',?,?,?)")
    .run(w.m.machine_id, JSON.stringify({ kind: 'batch', batch_id: 'b2' }), T0, T0, T0 + 60_000);
  assert.equal(w.claim(), null);
  assert.equal(w.jobs().length, 0);
});

test('a second claim gets none while the job is leased, and none after it is done', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  assert.equal(w.claim(), null);
  w.s.db.prepare("UPDATE jobs SET state='done', ended_at=?, lease_until=NULL WHERE id=?").run(T0, job.id);
  assert.equal(w.claim(), null);
  assert.equal(w.jobs().length, 1);
});

test('a lost job is offered again, up to 3 jobs for the red commit and then none', (t) => {
  const w = world(); t.after(w.s.close);
  for (let i = 1; i <= 3; i++) {
    const job = w.claim();
    assert.equal(job?.payload.kind, 'bisect', `job ${i}`);
    w.c.tick(w.ctx.leaseMs + 1000);
    assert.equal(expireLeases(w.ctx).length, 1);
  }
  assert.equal(w.claim(), null);
  const rows = w.jobs();
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.state === 'lost'));
});

test('a red batch with no from_sha gives green null and merged []', (t) => {
  const w = world({ fromSha: null }); t.after(w.s.close);
  const p = w.claim()!.payload as any;
  assert.equal(p.kind, 'bisect');
  assert.equal(p.green, null);
  assert.deepEqual(p.merged, []);
  assert.equal(p.red, 'sha2');
});

test('a green that is not among the merges gives merged []', (t) => {
  const w = world({ fromSha: 'unknown' }); t.after(w.s.close);
  const p = w.claim()!.payload as any;
  assert.equal(p.green, 'unknown');
  assert.deepEqual(p.merged, []);
});

test('with one test slot a leased bisect job blocks a second claim', (t) => {
  const w = world({ testSlots: 1 }); t.after(w.s.close);
  assert.equal(w.claim()!.payload.kind, 'bisect');
  assert.equal(w.claim(), null);
});
