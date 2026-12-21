// A sweep that fails halfway changes nothing (the loss of a lease is all or nothing), and the sweeper's timer never
// keeps the server alive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { getJob } from '../server/engine/jobs.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const LEASE_MS = 120_000;

test('a sweep whose database fails after the job was marked lost changes nothing, and the next sweep loses it normally', (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  c.tick(LEASE_MS + 1000);

  const snapshot = () => ({
    job: getJob(s.db, job.id)!.state,
    attempts: all(s.db, 'SELECT * FROM attempts'),
    task: one<any>(s.db, "SELECT stage, stage_since FROM tasks WHERE id='N-1'"),
    phases: all(s.db, 'SELECT * FROM phases ORDER BY id'),
    machine: one<any>(s.db, 'SELECT state FROM machines').state,
  });
  const before = snapshot();
  assert.equal(before.job, 'leased');
  const published = ctx.seen.length;

  // A database whose "set the machine asleep" statement throws; everything before it works on the real one.
  let hit = 0;
  const failing = new Proxy(s.db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (/UPDATE machines SET state='asleep'/.test(sql)) { hit++; throw new Error('disk is full'); }
          return target.prepare(sql);
        };
      }
      const v = (target as any)[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  assert.throws(() => expireLeases({ ...ctx, db: failing }), /disk is full/);
  assert.equal(hit, 1, 'the sweep got as far as the machine');

  const after = snapshot();
  assert.deepEqual(after, before, 'nothing changed');
  assert.equal(after.job, 'leased');
  assert.equal(after.attempts.length, 1);
  assert.equal((after.attempts[0] as any).outcome, null, 'the attempt has no outcome');
  assert.equal(s.db.isTransaction, false, 'the transaction was closed');
  assert.equal(ctx.seen.length, published, 'nothing was announced');

  const lost = expireLeases(ctx);
  assert.equal(lost.length, 1);
  assert.equal(getJob(s.db, job.id)!.state, 'lost');
  assert.equal(one<any>(s.db, 'SELECT outcome FROM attempts').outcome, 'lost');
  assert.equal(one<any>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  assert.equal(one<any>(s.db, 'SELECT phase FROM phases WHERE ended_at IS NULL').phase, 'asleep');
  assert.equal(one<any>(s.db, 'SELECT state FROM machines').state, 'asleep');
});

test('the sweeper timer never keeps the server alive: a process that only started it ends by itself', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/lease-sweeper-child.ts', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const result = await new Promise<{ code: number | null; timedOut: boolean }>((resolve) => {
    const kill = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: null, timedOut: true }); }, 5000);
    child.on('exit', (code) => { clearTimeout(kill); resolve({ code, timedOut: false }); });
  });
  assert.equal(result.timedOut, false, `the process was still running after 5 s (the timer keeps it alive); stderr: ${err}`);
  assert.equal(result.code, 0, err);
  assert.match(out, /sweeper started/);
});
