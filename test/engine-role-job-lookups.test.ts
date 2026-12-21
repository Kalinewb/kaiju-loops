// The two lookups triage and split share (server/engine/machine-failed.ts): a project's open jobs and a task's latest ended job.
import test from 'node:test';
import assert from 'node:assert/strict';
import { latestEndedJob, openJobs } from '../server/engine/machine-failed.ts';
import { SPLIT_JOBS } from '../server/engine/roles/split.ts';
import { TRIAGE_JOBS, openTriageJobs } from '../server/engine/triage.ts';
import { openSplitJobs } from '../server/engine/split.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';

const plain = (r: object | undefined) => r && { ...r };

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare('INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES (?,?,?,?,?,?,?)').run('other', 'O', 'Other', null, m.machine_id, 'development', T0);
  let at = T0;
  const job = (role: 'pm' | 'split', state: string, o: { project?: string; result?: object } = {}) => {
    at += 1000;
    s.db.prepare('INSERT INTO jobs (id, kind, task_id, project_id, machine_id, priority, payload, state, result, created_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(`j${at}`, 'role', 'N-1', o.project ?? 'p1', m.machine_id, 0, JSON.stringify({ role_name: role }), state, o.result ? JSON.stringify(o.result) : null, at, at);
    return at;
  };
  return { s, job };
}

test('openJobs counts only queued and leased jobs of that project and that filter', (t) => {
  const w = world(); t.after(w.s.close);
  w.job('pm', 'queued'); w.job('pm', 'leased'); w.job('pm', 'done'); w.job('pm', 'failed');
  w.job('pm', 'queued', { project: 'other' });
  w.job('split', 'queued'); w.job('split', 'leased'); w.job('split', 'leased');
  assert.equal(openJobs(w.s.db, 'p1', TRIAGE_JOBS), 2);
  assert.equal(openJobs(w.s.db, 'p1', SPLIT_JOBS), 3);
  assert.equal(openJobs(w.s.db, 'other', TRIAGE_JOBS), 1);
  assert.equal(openJobs(w.s.db, 'other', SPLIT_JOBS), 0);
  assert.equal(openTriageJobs(w.s.db, 'p1'), 2);
  assert.equal(openSplitJobs(w.s.db, 'p1'), 3);
});

test('latestEndedJob returns the newest done, failed or lost job of that filter only', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(latestEndedJob(w.s.db, 'N-1', TRIAGE_JOBS), undefined);
  w.job('pm', 'queued'); w.job('pm', 'leased');
  assert.equal(latestEndedJob(w.s.db, 'N-1', TRIAGE_JOBS), undefined, 'open jobs are not ended');
  const t1 = w.job('pm', 'done', { result: { outcome: 'env_failed' } });
  assert.deepEqual(plain(latestEndedJob(w.s.db, 'N-1', TRIAGE_JOBS)), { state: 'done', ended_at: t1, outcome: 'env_failed' });
  const t2 = w.job('pm', 'failed');
  assert.deepEqual(plain(latestEndedJob(w.s.db, 'N-1', TRIAGE_JOBS)), { state: 'failed', ended_at: t2, outcome: null });
  const t3 = w.job('pm', 'lost');
  assert.equal(latestEndedJob(w.s.db, 'N-1', TRIAGE_JOBS)?.ended_at, t3);
  w.job('pm', 'queued');
  assert.equal(latestEndedJob(w.s.db, 'N-1', TRIAGE_JOBS)?.ended_at, t3, 'a newer open job does not count');
  assert.equal(latestEndedJob(w.s.db, 'N-1', SPLIT_JOBS), undefined, 'the other kind is not seen');
  const t4 = w.job('split', 'done', { result: { outcome: 'ok' } });
  assert.deepEqual(plain(latestEndedJob(w.s.db, 'N-1', SPLIT_JOBS)), { state: 'done', ended_at: t4, outcome: 'ok' });
  assert.equal(latestEndedJob(w.s.db, 'N-1', TRIAGE_JOBS)?.ended_at, t3);
});
