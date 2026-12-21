import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { storeEvents } from '../server/engine/report.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const eventsSeen = () => ctx.seen.filter((x) => x.topic === 'events').length;
  const store = (events: unknown[]) => storeEvents(ctx, m.machine_id, job.id, events);
  return { s, c, store, eventsSeen };
}
const modelRun = (n: number) => ({ id: id(n), kind: 'model_run', data: {
  role: 'build', provider_kind: null, model_id: 'm', effort: 'medium', started_at: 1000 - MIN, ended_at: 1000, cost_usd: null, cost_estimated: false,
  tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok',
} });
const checkRun = (n: number) => ({ id: id(n), kind: 'check_run', data: {
  layer: 'own', cmd: 'npm test', tree_sha: 'abc1234', exit: 0, ok: true, cached: false, flaky: false, queued_ms: 0, duration_ms: 5,
} });

test('a stored model run tells the open screens', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.eventsSeen();
  assert.equal(w.store([modelRun(1)]), 1);
  assert.equal(w.eventsSeen(), before + 1);
});

test('a stored check run tells the open screens', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.eventsSeen();
  assert.equal(w.store([checkRun(2)]), 1);
  assert.equal(w.eventsSeen(), before + 1);
});

test('a replay that stores nothing tells nobody', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.store([modelRun(1)]), 1);
  const after = w.eventsSeen();
  assert.equal(w.store([modelRun(1)]), 0);
  assert.equal(w.eventsSeen(), after);
});

test('a batch of only progress tells nobody', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.eventsSeen();
  assert.equal(w.store([{ id: id(3), kind: 'progress', data: { text: 'working' } }]), 0);
  assert.equal(w.eventsSeen(), before);
});

test('an event the server refuses publishes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.eventsSeen();
  assert.throws(() => w.store([modelRun(4), { id: id(5), kind: 'nonsense' }]));
  assert.equal(w.eventsSeen(), before);
});
