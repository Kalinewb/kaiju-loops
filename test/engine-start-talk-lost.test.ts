// A start talk whose computer went away: the sweep that loses its job tells the open screens ('loops', the topic the
// talk is read on), once, after the change is committed, and not at all when the sweep fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { Outbox } from '../server/engine/context.ts';
import { createJob, getJob, leaseJob } from '../server/engine/jobs.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { saveProviderKey } from '../server/engine/keys.ts';
import { makeStartJob, startTalk } from '../server/engine/start-job.ts';
import type { StreamMessage } from '../shared/api.ts';
import { setup } from './helpers/server.ts';
import { T0, clock, joinMachine, makeCtx } from './helpers/engine.ts';

/** A ready machine, a provider and a project that is still being set up, with one start job queued. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('new','RB','Recipe box',?)").run(T0);
  s.db.prepare("INSERT INTO loops (project_id) VALUES ('new')").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES ('pv','openai-compat','pv','http://127.0.0.1:1111/pv',?,?)")
    .run(JSON.stringify([{ id: 'm-small', tier: 'small' }]), T0);
  saveProviderKey(s.dir, 'pv', 'not-a-real-key');
  const made = makeStartJob(ctx, new Outbox(), 'new', { idea: 'A place for my recipes', answered: [] });
  assert.ok(made.ok);
  const jobId = made.jobId;
  const claim = () => assert.equal(claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })?.id, jobId);
  /** The topics published since `from`. */
  const topics = (from: number) => ctx.seen.slice(from).map((m) => m.topic);
  return { s, c, ctx, machineId, jobId, claim, topics };
}

test('one sweep fails the talk and tells the screens once, after the job is committed as lost', (t) => {
  const w = world(t);
  w.claim();
  w.c.tick(w.ctx.leaseMs + 1);
  const before = w.ctx.seen.length;
  const atPublish: { open: boolean; state: string }[] = [];
  const publish = (m: StreamMessage) => {
    if (m.topic === 'loops') atPublish.push({ open: w.s.db.isTransaction, state: getJob(w.s.db, w.jobId)!.state });
    w.ctx.publish(m);
  };
  assert.equal(expireLeases({ ...w.ctx, publish }).length, 1);
  const talk = startTalk(w.s.db, 'new');
  assert.equal(talk.state, 'failed');
  assert.equal(talk.failure?.code, 'start_talk_lost');
  assert.equal(w.topics(before).filter((x) => x === 'loops').length, 1);
  assert.deepEqual(atPublish, [{ open: false, state: 'lost' }]);

  const after = w.ctx.seen.length;
  assert.equal(expireLeases(w.ctx).length, 0);
  assert.deepEqual(w.topics(after), [], 'a second sweep has nothing to tell');
});

test('a start job that is queued, or whose lease still runs, publishes nothing', (t) => {
  const w = world(t);
  const sweep = () => {
    // The machine has just been heard from, so it has nothing to announce either.
    w.s.db.prepare('UPDATE machines SET last_seen_at=?').run(w.c.now);
    const from = w.ctx.seen.length;
    assert.equal(expireLeases(w.ctx).length, 0);
    assert.deepEqual(w.topics(from), []);
  };
  w.c.tick(w.ctx.leaseMs + 1);
  sweep();
  assert.equal(getJob(w.s.db, w.jobId)!.state, 'queued');
  w.claim();
  w.c.tick(w.ctx.leaseMs - 1);
  sweep();
  assert.equal(getJob(w.s.db, w.jobId)!.state, 'leased');
});

test('another lost role job does not say the talk changed', (t) => {
  const w = world(t);
  const other = createJob(w.s.db, { kind: 'role', projectId: 'new', machineId: w.machineId, payload: { role_name: 'lead' } }, w.c.now);
  leaseJob(w.s.db, other, w.c.now, w.ctx.leaseMs);
  w.c.tick(w.ctx.leaseMs + 1);
  const from = w.ctx.seen.length;
  assert.deepEqual(expireLeases(w.ctx).map((j) => j.id), [other]);
  assert.ok(!w.topics(from).includes('loops'));
});

test('a sweep that fails and is rolled back publishes nothing, and the job stays leased', (t) => {
  const w = world(t);
  w.claim();
  w.c.tick(w.ctx.leaseMs + 1);
  const from = w.ctx.seen.length;
  // The last statement of the sweep throws, so the lost talk has already been noted for the screens.
  let hit = 0;
  const failing = new Proxy(w.s.db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (/WHERE state IN \('ready','running'\)/.test(sql)) { hit++; throw new Error('disk is full'); }
          return target.prepare(sql);
        };
      }
      const v = (target as any)[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  assert.throws(() => expireLeases({ ...w.ctx, db: failing }), /disk is full/);
  assert.equal(hit, 1);
  assert.equal(w.s.db.isTransaction, false);
  assert.deepEqual(w.topics(from), []);
  assert.equal(getJob(w.s.db, w.jobId)!.state, 'leased');
  assert.equal(startTalk(w.s.db, 'new').state, 'thinking');
});
