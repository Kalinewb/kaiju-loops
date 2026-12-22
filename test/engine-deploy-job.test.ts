// The server half of a release: a project whose main line is ready to ship gets one deploy job for its machine, only
// when the step would do something; the job counts as a test run on the machine's slots; what it returns is the state the
// next job is given. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { deployDue } from '../server/engine/deploy-job.ts';
import { finishWork } from '../server/engine/report.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const SETTINGS = { branches: ['deploy'], every: 0 };
const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

function world(o: { stage?: 'prototype' | 'development' | 'maintained'; loop?: boolean; deploy?: string; merged?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: o.stage ?? 'prototype', loop: o.loop });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET deploy=? WHERE id='p1'").run(o.deploy ?? JSON.stringify(SETTINGS));
  s.db.prepare('UPDATE machines SET test_slots=1').run();
  let seq = 1;
  const merge = (sha: string, at = c.now - 5000) => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(at, sha, id);
  };
  if (o.merged !== false) merge(SHA1);
  const batch = (sha: string, result: 'green' | 'red' | null) => {
    s.db.prepare('INSERT INTO batches (id, project_id, sha, started_at, ended_at, result) VALUES (?,?,?,?,?,?)').run(`b${sha.slice(0, 3)}${c.now}`, 'p1', sha, c.now - 2000, c.now - 1000, result);
  };
  const claim = (slots = 1) => claimWork(ctx, m.machine_id, { free_engineer_slots: 0, free_test_slots: slots });
  const finish = (jobId: string, req: any) => finishWork(ctx, m.machine_id, jobId, req);
  const deploys = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='deploy' ORDER BY created_at, rowid");
  return { s, m, c, claim, finish, merge, batch, deploys };
}
const DONE = (sha: string, extra: object = {}) => ({ result: { outcome: 'done', state: { sha, held: null, at: 0, live: true, waitingSince: null, overdue: false, snapshot: null, refused: null, pending: null, ...extra }, outcomes: [] } });

test('a running Prototype project with settings and a merged task gets a deploy job with that commit, the settings, no state and a passed suite', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'deploy');
  const p = job.payload as any;
  assert.equal(p.sha, SHA1);
  assert.deepEqual(p.config, SETTINGS);
  assert.equal(p.state, null);
  assert.equal(p.suite, 'passed');
  assert.deepEqual(p.project, { id: 'p1', key: 'N', name: 'Notch', repo_url: null, main_branch: 'main' });
  assert.equal(job.connection, undefined);
  const row = one<any>(w.s.db, 'SELECT * FROM jobs WHERE id=?', job.id);
  assert.equal(row.kind, 'deploy'); assert.equal(row.state, 'leased'); assert.equal(row.task_id, null); assert.equal(row.attempt_id, null);
});

test('a red whole-suite run on that commit makes the suite verdict failed', (t) => {
  const w = world(); t.after(w.s.close);
  w.batch(SHA1, 'red');
  assert.equal((w.claim()!.payload as any).suite, 'failed');
});

test('while a deploy job is leased on a machine with one test slot, no other test-slot job is handed out and no second deploy job is made', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'deploy');
  // a checks job waits for a test slot
  w.s.db.prepare("INSERT INTO jobs (id, kind, task_id, project_id, machine_id, priority, payload, state, created_at) VALUES ('chk','checks',NULL,'p1',?,0,'{\"kind\":\"checks\"}','queued',?)").run(w.m.machine_id, T0);
  assert.equal(w.claim(1), null);
  assert.equal(one<any>(w.s.db, "SELECT state FROM jobs WHERE id='chk'").state, 'queued');
  assert.equal(w.deploys().length, 1);
  // after the deploy job is done the checks job is the one that is handed out, still with no second deploy job
  w.c.tick(1000);
  w.finish(job.id, DONE(SHA1));
  assert.equal(w.claim(1)!.id, 'chk');
  assert.equal(w.deploys().length, 1);
});

test('after a finished step on that commit no job is made for it; a new merge gets a job that carries the stored state', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.c.tick(1000);
  assert.deepEqual(w.finish(job.id, DONE(SHA1, { at: w.c.now })), { ok: true, ignored: false });
  w.c.tick(120_000);
  assert.equal(w.claim(), null, 'the same commit is not released again');
  assert.equal(w.deploys().length, 1);
  w.merge(SHA2, w.c.now - 1000);
  w.c.tick(1000);
  const next = w.claim()!;
  const p = next.payload as any;
  assert.equal(p.kind, 'deploy');
  assert.equal(p.sha, SHA2);
  assert.equal(p.state.sha, SHA1);
  assert.equal(p.state.live, true);
  assert.equal(w.deploys().length, 2);
});

test('a job that ended less than a minute ago holds the next one back, whatever the commit', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.finish(job.id, DONE(SHA1));
  w.merge(SHA2, w.c.now);
  w.c.tick(30_000);
  assert.equal(w.claim(), null);
  w.c.tick(31_000);
  assert.equal((w.claim()!.payload as any).sha, SHA2);
});

test('a step that returned nothing (not run) leaves no state: the next job starts again with state null', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.finish(job.id, { result: { outcome: 'not_run', detail: 'The repository could not be reached.' } });
  w.c.tick(61_000);
  const next = w.claim()!;
  assert.equal((next.payload as any).state, null);
  assert.equal((next.payload as any).sha, SHA1);
});

test('settings of {}, settings that are a list instead of an object, a Maintained project, a stopped loop and no merged task all give no deploy job', (t) => {
  for (const o of [{ deploy: '{}' }, { deploy: '[1]' }, { stage: 'maintained' as const }, { loop: false }, { merged: false }]) {
    const w = world(o);
    w.batch(SHA1, 'green');
    assert.equal(w.claim(), null, JSON.stringify(o));
    assert.equal(w.deploys().length, 0);
    w.s.close();
  }
});

test('another machine\'s project is not given to this machine', (t) => {
  const w = world(); t.after(w.s.close);
  const other = joinMachine(w.s.db, 'Other');
  w.s.db.prepare('UPDATE machines SET test_slots=1').run();
  assert.equal(claimWork(makeCtx(w.s.db, w.c), other.machine_id, { free_engineer_slots: 0, free_test_slots: 1 }), null);
  assert.equal(w.deploys().length, 0);
});

test('with no free test slot on either side no deploy job is made', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim(0), null);
  assert.equal(w.deploys().length, 0);
});

test('In development: no job while the newest ended run is red or there is none; a green run on S gives a job on S with a passed suite', (t) => {
  const w = world({ stage: 'development' }); t.after(w.s.close);
  assert.equal(w.claim(), null, 'no whole-suite run yet');
  w.batch(SHA1, 'green');
  w.c.tick(5000);
  w.batch(SHA2, 'red');
  assert.equal(w.claim(), null, 'the newest ended run is red');
  w.c.tick(5000);
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at) VALUES ('open','p1',?,?)").run(SHA2, w.c.now);
  assert.equal(w.claim(), null, 'a run still going is not an ended run');
  w.s.db.prepare("DELETE FROM batches WHERE id='open'").run();
  w.c.tick(5000);
  w.batch(SHA2, 'green');
  const job = w.claim()!;
  const p = job.payload as any;
  assert.equal(p.kind, 'deploy');
  assert.equal(p.sha, SHA2);
  assert.equal(p.suite, 'passed');
});

test('In development a run that could not run has no verdict: the newest green one still counts', (t) => {
  const w = world({ stage: 'development' }); t.after(w.s.close);
  w.batch(SHA1, 'green');
  w.c.tick(5000);
  w.batch(SHA2, null);
  assert.equal((w.claim()!.payload as any).sha, SHA1);
});

test('deployDue: a pending push past `every` is due, the same commit is not, a release within `every` is not', () => {
  const now = T0;
  const cfg = { every: 600 };
  const idle = { sha: SHA1, held: null, at: now - 700_000, live: true, waitingSince: null, overdue: false, snapshot: null, refused: null, pending: null };
  assert.equal(deployDue(cfg, { ...idle, pending: { sha: SHA1, at: now - 601_000 } }, SHA1, now), true);
  assert.equal(deployDue(cfg, { ...idle, pending: { sha: SHA1, at: now - 100_000 } }, SHA1, now), false);
  assert.equal(deployDue(cfg, idle, SHA1, now), false, 'the same commit as state.sha');
  assert.equal(deployDue(cfg, { ...idle, held: SHA2 }, SHA2, now), false, 'a held commit is not tried again');
  assert.equal(deployDue(cfg, idle, SHA2, now), true, 'a new commit after `every`');
  assert.equal(deployDue(cfg, { ...idle, at: now - 100_000 }, SHA2, now), false, 'state.at within `every`');
  assert.equal(deployDue({}, { ...idle, at: now - 1_000_000 }, SHA2, now), false, 'the default every is 1800 s');
  assert.equal(deployDue({}, { ...idle, at: now - 1_801_000 }, SHA2, now), true);
  assert.equal(deployDue(cfg, null, SHA1, now), true, 'no state yet');
  assert.equal(deployDue({ every: 0 }, { ...idle, at: now }, SHA2, now), true, 'every 0 is never too soon');
});

test('deployDue: with a health address, a release that is not live yet is watched', () => {
  const now = T0;
  const waiting = { sha: SHA1, held: null, at: now - 10_000, live: false, waitingSince: now - 10_000, overdue: false, snapshot: null, refused: null, pending: null };
  assert.equal(deployDue({ every: 600, health: 'https://x/health' }, waiting, SHA1, now), true);
  assert.equal(deployDue({ every: 600 }, waiting, SHA1, now), false, 'with no health address nothing is watched');
  assert.equal(deployDue({ every: 600, health: 'https://x/health' }, { ...waiting, live: true }, SHA1, now), false);
});

test('deployDue: a refused settings problem waits for the settings to change', () => {
  const now = T0;
  const state = { sha: null, held: null, at: 0, live: false, waitingSince: null, overdue: false, snapshot: null, refused: 'branches must be a list of branch names', pending: null };
  const was = { branches: 'x' };
  assert.equal(deployDue(was, state, SHA1, now, was), false, 'unchanged settings');
  assert.equal(deployDue({ ...was }, state, SHA1, now, { branches: 'x' }), false, 'equal by value, not by identity');
  assert.equal(deployDue({ branches: ['deploy'] }, state, SHA1, now, was), true, 'changed settings');
});

test('a refused step is not made again for the same settings, and is made once the settings change', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.c.tick(1000);
  w.finish(job.id, DONE(SHA1, { sha: null, refused: 'branches must be a list of branch names' }));
  w.merge(SHA2, w.c.now);
  w.c.tick(120_000);
  assert.equal(w.claim(), null);
  assert.equal(w.deploys().length, 1);
  w.s.db.prepare("UPDATE projects SET deploy=? WHERE id='p1'").run(JSON.stringify({ branches: ['deploy'], every: 0, snapshots: 2 }));
  const next = w.claim()!;
  assert.equal((next.payload as any).kind, 'deploy');
  assert.equal((next.payload as any).state.refused, 'branches must be a list of branch names');
});

test('a deploy job whose lease ran out is lost and the next one waits a minute', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  w.s.db.prepare("UPDATE jobs SET state='lost', ended_at=?, lease_until=NULL WHERE id=?").run(w.c.now, job.id);
  w.c.tick(30_000);
  assert.equal(w.claim(), null);
  w.c.tick(31_000);
  assert.equal(w.claim()!.payload.kind, 'deploy');
});
