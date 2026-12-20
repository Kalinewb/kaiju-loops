import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createJob } from '../server/engine/jobs.ts';
import { checkDurations, estimateMinutes, median, orderQueue, queueCause, testQueue } from '../server/engine/queue.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';

const MIN = 60_000;

function world(slots = 1) {
  const s = setup(); const m = joinMachine(s.db).machine_id; const other = joinMachine(s.db, 'Other').machine_id;
  seedProject(s.db, m);
  s.db.prepare('UPDATE machines SET test_slots=? WHERE id=?').run(slots, m);
  return { s, db: s.db, m, other };
}

let seq = 100;
function checks(db: DatabaseSync, machineId: string, at: number, o: { priority?: string; kind?: string; state?: string; projectId?: string } = {}) {
  const taskId = `N-${++seq}`;
  addTask(db, taskId, seq, { priority: o.priority, kind: o.kind, stage: 'tests' });
  const id = createJob(db, { kind: 'checks', projectId: o.projectId ?? 'p1', taskId, machineId }, at);
  if (o.state) db.prepare('UPDATE jobs SET state=? WHERE id=?').run(o.state, id);
  return id;
}

/** An earlier checks job with one stored row for each command. */
function ran(db: DatabaseSync, machineId: string, durations: (number | null)[], o: { state?: string; cached?: boolean; projectId?: string } = {}) {
  const job = createJob(db, { kind: 'checks', projectId: o.projectId ?? 'p1', machineId }, T0 - 1000);
  db.prepare('UPDATE jobs SET state=? WHERE id=?').run(o.state ?? 'done', job);
  for (const d of durations) {
    db.prepare("INSERT INTO check_runs (id, job_id, layer, cmd, cached, duration_ms) VALUES (?,?,'own','test',?,?)").run(randomUUID(), job, o.cached ? 1 : 0, d);
  }
}

test('urgent jobs go first, then the oldest, then the id', () => {
  const j = (id: string, urgent: boolean, createdAt: number) => ({ id, urgent, createdAt });
  const input = [j('old', false, 1), j('late-urgent', true, 9), j('b', false, 5), j('a', false, 5), j('urgent', true, 4)];
  assert.deepEqual(orderQueue(input).map((x) => x.id), ['urgent', 'late-urgent', 'old', 'a', 'b']);
  assert.equal(input[0]!.id, 'old', 'the list given is not changed');
});

test('the median of none, an odd and an even number of values', () => {
  assert.equal(median([]), null);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([4, 1, 2, 100]), 3);
});

test('the estimate is the runs ahead times the median, shared between the slots', () => {
  assert.equal(estimateMinutes(3, 4 * MIN, 1), 12);
  assert.equal(estimateMinutes(4, 4 * MIN, 2), 8);
  assert.equal(estimateMinutes(1, 2000, 1), 1, 'a short wait is never 0 minutes');
  assert.equal(estimateMinutes(1, 4 * MIN, 2), null, 'a slot is free for it');
  assert.equal(estimateMinutes(0, 4 * MIN, 1), null);
  assert.equal(estimateMinutes(3, null, 1), null, 'no history, no minutes');
  assert.equal(estimateMinutes(3, 4 * MIN, 0), null);
});

test('the cause has a code and both wordings, and names minutes only when there are some', () => {
  const c = queueCause(3, 12, { medianMs: 4 * MIN, samples: 7, slots: 1 });
  assert.equal(c.code, 'waiting_tests');
  assert.equal(c.plain, 'Waiting for the tests · 3 ahead · about 12 min');
  assert.equal(c.tech, 'waiting for the tests · 3 ahead · about 12 min (test slots 1, median 240 s over 7 run(s))');
  const none = queueCause(2, null, { medianMs: null, samples: 0, slots: 1 });
  assert.equal(none.plain, 'Waiting for the tests · 2 ahead');
  assert.match(none.tech, /no earlier check runs/);
  assert.equal(queueCause(0, null).plain, 'Waiting for the tests · next in line');
});

test('the queue gives each waiting job its place, estimate and cause; a running run counts as ahead', (t) => {
  const w = world(); t.after(w.s.close);
  checks(w.db, w.m, T0, { state: 'leased' });
  const first = checks(w.db, w.m, T0 + 1, { priority: 'high' });
  const second = checks(w.db, w.m, T0 + 2);
  const critical = checks(w.db, w.m, T0 + 3, { priority: 'critical' });
  const repair = checks(w.db, w.m, T0 + 4, { kind: 'repair' });
  checks(w.db, w.other, T0);
  checks(w.db, w.m, T0, { state: 'done' });
  createJob(w.db, { kind: 'merge', projectId: 'p1', machineId: w.m }, T0);
  for (const d of [3, 4, 9]) ran(w.db, w.m, [d * MIN]);

  const q = testQueue(w.db, w.m);
  assert.deepEqual(q.map((e) => e.jobId), [critical, repair, first, second], 'high does not jump the queue');
  assert.deepEqual(q.map((e) => e.position), [1, 2, 3, 4]);
  assert.deepEqual(q.map((e) => e.ahead), [1, 2, 3, 4]);
  assert.deepEqual(q.map((e) => e.minutes), [4, 8, 12, 16]);
  assert.equal(q[2]!.samples, 3);
  assert.equal(q[2]!.cause.plain, 'Waiting for the tests · 3 ahead · about 12 min');
});

test('two test slots halve the wait', (t) => {
  const w = world(2); t.after(w.s.close);
  ran(w.db, w.m, [4 * MIN]);
  for (let i = 0; i < 5; i++) checks(w.db, w.m, T0 + i);
  assert.deepEqual(testQueue(w.db, w.m).map((e) => e.minutes), [null, null, 4, 6, 8]);
});

test('with no history there is a place and no minutes', (t) => {
  const w = world(); t.after(w.s.close);
  checks(w.db, w.m, T0); checks(w.db, w.m, T0 + 1);
  const q = testQueue(w.db, w.m);
  assert.deepEqual(q.map((e) => [e.position, e.minutes, e.samples]), [[1, null, 0], [2, null, 0]]);
  assert.equal(q[1]!.cause.plain, 'Waiting for the tests · 1 ahead');
  assert.deepEqual(testQueue(w.db, 'no-such-machine'), []);
});

test('a run\'s time is the sum of its commands, from finished jobs of that project, without cached ones', (t) => {
  const w = world(); t.after(w.s.close);
  w.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','K','Kaiju',?,'development',?)").run(w.m, T0);
  ran(w.db, w.m, [MIN, 2 * MIN, null]);
  ran(w.db, w.m, [5 * MIN], { state: 'failed' });
  ran(w.db, w.m, [99 * MIN], { state: 'leased' });
  ran(w.db, w.m, [99 * MIN], { state: 'lost' });
  ran(w.db, w.m, [0], { cached: true });
  ran(w.db, w.m, [30 * MIN], { projectId: 'p2' });
  assert.deepEqual(checkDurations(w.db, 'p1').sort((a, b) => a - b), [3 * MIN, 5 * MIN]);
  assert.deepEqual(checkDurations(w.db, 'p2'), [30 * MIN]);
});
