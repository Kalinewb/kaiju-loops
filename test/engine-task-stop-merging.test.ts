// The owner's Stop is refused while the task's merge job is leased (a push to the main line may be under way), so a change
// that reaches the main line is never left on a held task. A merge job still queued is stopped as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Words } from '../shared/api.ts';
import { STOP_MERGING_REFUSAL_CODES, isWordCode, words } from '../shared/words.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };

async function world(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, clock());
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'], projectStage: 'prototype' });
  const claim = (): ClaimedJob | null => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  const task = () => one<any>(s.db, "SELECT * FROM tasks WHERE id='N-1'");
  const snapshot = () => JSON.stringify(['tasks', 'jobs', 'phases', 'events', 'changes'].map((tb) => all(s.db, `SELECT * FROM ${tb}`)));
  /** Builds and tests the task; a prototype skips the review, so the merge job is next. */
  const toMerging = () => {
    finish(claim()!, BUILD_OK);
    finish(claim()!, { outcome: 'passed' } as JobResult);
    assert.equal(task().stage, 'merging');
  };
  return { ...s, claim, finish, task, snapshot, toMerging, stop: () => s.call('POST', '/api/tasks/N-1/stop') };
}

test('a Stop while the merge job is leased is refused with nothing written, and the merge finish is still taken', async (t) => {
  const w = await world(t);
  w.toMerging();
  const merge = w.claim()!;
  assert.equal(merge.payload.kind, 'merge');
  assert.equal(one<any>(w.db, 'SELECT state FROM jobs WHERE id=?', merge.id).state, 'leased');
  const before = w.snapshot();
  const r = await w.stop();
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'stop_task_merging');
  assert.ok(String(r.json.tech).trim());
  assert.equal(r.json.error, words('stop_task_merging').plain);
  assert.equal(w.snapshot(), before, 'nothing was written');

  const fin = w.finish(merge, { outcome: 'merged', sha: 'cafe1234' } as JobResult);
  assert.notEqual(fin.ignored, true);
  assert.equal(w.task().stage, 'merged');
  assert.equal(one<any>(w.db, "SELECT outcome FROM attempts WHERE task_id='N-1'").outcome, 'merged');
});

test('a Stop while the merge job is still queued ends it and holds the task', async (t) => {
  const w = await world(t);
  w.toMerging();
  const job = one<any>(w.db, "SELECT * FROM jobs WHERE task_id='N-1' AND kind='merge'");
  assert.equal(job.state, 'queued');
  const r = await w.stop();
  assert.equal(r.status, 200);
  assert.equal(one<any>(w.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, 'lost');
  assert.equal(w.task().stage, 'held');
  assert.equal(one<any>(w.db, "SELECT cause_code FROM phases WHERE task_id='N-1' AND ended_at IS NULL").cause_code, 'held_stopped');
});

test('every merging refusal code is a word code with both wordings and was answered', async (t) => {
  const w = await world(t);
  w.toMerging(); w.claim();
  const r = await w.stop();
  for (const code of STOP_MERGING_REFUSAL_CODES) {
    assert.ok(isWordCode(code), code);
    const x: Words = words(code);
    assert.ok(x.tech.trim() && x.plain.trim(), `${code}: both wordings`);
  }
  assert.ok((STOP_MERGING_REFUSAL_CODES as readonly string[]).includes(r.json.code));
  assert.equal(r.json.code, 'stop_task_merging');
});
