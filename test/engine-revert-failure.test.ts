// A task taken back out of the main line keeps the owner's hint; what failed reaches its next attempt as "what happened".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJob, leaseJob } from '../server/engine/jobs.ts';
import { buildPayload } from '../server/engine/payload.ts';
import { finishWork } from '../server/engine/report.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const RED_SHA = 'a'.repeat(40);
const REVERT_SHA = 'b'.repeat(40);

/** A merged task N-2 with the owner's hint, on a red main line; `revert` runs a bisect that takes it back out. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: 'maintained' });
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha='sha0', attempts_count=1, hint='the owner wrote this' WHERE id='N-2'").run(T0 - 5000);
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b-red','p1',?,'g0',?,?,'red','[]')").run(RED_SHA, T0 - 500, T0 - 400);
  c.tick(5000);
  const revert = (failed?: { cmd: string; exit: number; output_tail: string }) => {
    const id = createJob(s.db, { kind: 'bisect', projectId: 'p1', machineId: m.machine_id, payload: {
      kind: 'bisect', project: { id: 'p1', key: 'N', name: 'Notch', repo_url: null, main_branch: 'main' }, green: 'g0', red: RED_SHA,
      merged: [{ task_id: 'N-2', from: 'g0', sha: 'sha0' }], checks: [{ cmd: 'npm test', expect: 'exit0' }], timeout_s: 60 } }, c.now);
    leaseJob(s.db, id, c.now, ctx.leaseMs);
    finishWork(ctx, m.machine_id, id, { result: { outcome: 'done', culprit: 'N-2', revert_sha: REVERT_SHA, suspects: ['N-2'],
      outcomes: [{ code: 'reverted', tech: 'reverted N-2' }], ...(failed ? { failed } : {}) } } as any);
  };
  const attempt = (n: number, startedAt: number, endedAt: number | null, tech: string | null) =>
    s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, fail_code, fail_tech, fail_plain, counted) VALUES (?,'N-2',?,?,?,?,?,?,?,1)")
      .run(`a${n}`, n, startedAt, endedAt, endedAt === null ? null : 'checks_failed', tech === null ? null : 'checks_failed', tech, tech === null ? null : 'The tests did not pass.');
  const build = (id: string) => buildPayload(s.db, 'build', 'N-2', id) as BuildPayload;
  return { s, c, revert, attempt, build };
}

test('after a revert with a failed command the hint is unchanged and last_failure holds the command and the end of its output', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(1, T0 - 9000, T0 - 6000, 'old failure');
  w.attempt(2, T0 + 6000, null, null);
  w.revert({ cmd: 'npm test', exit: 1, output_tail: 'noise\n'.repeat(1000) + 'THE-END-OF-OUTPUT' });
  const p = w.build('a2');
  assert.equal(p.task.hint, 'the owner wrote this');
  assert.match(p.last_failure ?? '', /npm test/);
  assert.ok((p.last_failure ?? '').endsWith('THE-END-OF-OUTPUT'));
  assert.ok((p.last_failure ?? '').length <= 4000);
});

test('a failed attempt that ended after the revert is what last_failure tells', (t) => {
  const w = world(); t.after(w.s.close);
  w.revert({ cmd: 'npm test', exit: 1, output_tail: 'red output' });
  w.c.tick(1000);
  w.attempt(2, w.c.now, w.c.now + 500, 'The newest attempt broke the lint rule.');
  const text = w.build('a2').last_failure ?? '';
  assert.match(text, /The newest attempt broke the lint rule\./);
  assert.doesNotMatch(text, /red output/);
});

test('a revert with no failed command leaves last_failure null', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(2, T0 + 6000, null, null);
  w.revert();
  const p = w.build('a2');
  assert.equal(p.last_failure, null);
  assert.equal(p.task.hint, 'the owner wrote this');
  assert.equal(one<any>(w.s.db, "SELECT json_extract(data,'$.failure') AS f FROM events WHERE task_id='N-2' AND kind='reverted'").f, null);
});
