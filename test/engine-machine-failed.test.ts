// One count of failures of the machine in a row serves triage and split (server/engine/machine-failed.ts). One task holds a
// mix of triage and split jobs; each filter must count only its own, and both follow the same rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { machineFailedInRow } from '../server/engine/machine-failed.ts';
import { SPLIT_JOBS } from '../server/engine/roles/split.ts';
import { nextSplitTask, splitMachineFailedInRow } from '../server/engine/split.ts';
import { TRIAGE_JOBS, machineFailedInRow as triageFailedInRow, nextTriageTask } from '../server/engine/triage.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';

type Kind = 'failed' | 'env' | 'limit' | 'ok' | 'lost';
const ROLE = { triage: 'pm', split: 'split' } as const;
const FILTER = { triage: TRIAGE_JOBS, split: SPLIT_JOBS } as const;
const KINDS = ['triage', 'split'] as const;

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  let at = T0 + 1000;
  /** Adds one finished job of a role for N-1, each a second after the one before. */
  const job = (which: 'triage' | 'split', kind: Kind) => {
    at += 1000;
    const state = kind === 'failed' ? 'failed' : kind === 'lost' ? 'lost' : 'done';
    const result = kind === 'env' ? { outcome: 'env_failed' } : kind === 'limit' ? { outcome: 'limit' } : kind === 'ok' ? { outcome: 'ok' } : null;
    s.db.prepare('INSERT INTO jobs (id, kind, task_id, project_id, machine_id, priority, payload, state, result, created_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(`j${at}`, 'role', 'N-1', 'p1', m.machine_id, 0, JSON.stringify({ role_name: ROLE[which] }), state, result ? JSON.stringify(result) : null, at, at);
  };
  const row = (which: 'triage' | 'split') => machineFailedInRow(s.db, 'N-1', FILTER[which]);
  /** The owner edits the task and puts it back: its updated_at moves past every job so far. */
  const change = () => { at += 1000; s.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(at, 'N-1'); };
  return { s, job, row, change, now: () => at + 60 * 60_000 };
}

for (const which of KINDS) {
  const other = which === 'triage' ? 'split' : 'triage';

  test(`${which}: counts only its own jobs`, (t) => {
    const w = world(); t.after(w.s.close);
    w.job(which, 'env'); w.job(other, 'ok'); w.job(which, 'failed'); w.job(other, 'env');
    assert.equal(w.row(which), 2, 'the other role does not add and does not end the row');
    assert.equal(w.row(other), 1, 'the other role has its own row, ended by its own usable answer');
  });

  test(`${which}: a limit between two failures neither adds nor ends the row`, (t) => {
    const w = world(); t.after(w.s.close);
    w.job(which, 'env'); w.job(which, 'limit'); w.job(which, 'failed');
    assert.equal(w.row(which), 2);
  });

  test(`${which}: a usable answer ends the row`, (t) => {
    const w = world(); t.after(w.s.close);
    w.job(which, 'env'); w.job(which, 'ok'); w.job(which, 'failed');
    assert.equal(w.row(which), 1, 'only the failure after the usable answer counts');
    w.job(which, 'ok');
    assert.equal(w.row(which), 0);
  });

  test(`${which}: a lost job is ignored`, (t) => {
    const w = world(); t.after(w.s.close);
    w.job(which, 'env'); w.job(which, 'lost'); w.job(which, 'failed');
    assert.equal(w.row(which), 2, 'a lost job neither adds nor ends the row');
  });
}

test('the two exports of triage.ts and split.ts give the shared count', (t) => {
  const w = world(); t.after(w.s.close);
  w.job('triage', 'env'); w.job('split', 'failed'); w.job('split', 'env');
  assert.equal(triageFailedInRow(w.s.db, 'N-1'), w.row('triage'));
  assert.equal(splitMachineFailedInRow(w.s.db, 'N-1'), w.row('split'));
  assert.equal(w.row('triage'), 1);
  assert.equal(w.row('split'), 2);
});

test('triage is offered again once the task is changed after the cap was reached', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-1'").run();
  for (let i = 0; i < ENV_FAILED_CAP; i++) w.job('triage', 'env');
  assert.equal(w.row('triage'), ENV_FAILED_CAP);
  assert.equal(nextTriageTask(w.s.db, 'p1', w.now()), undefined, 'stopped at the cap');
  w.change();
  assert.equal(w.row('triage'), 0);
  assert.equal(nextTriageTask(w.s.db, 'p1', w.now())?.id, 'N-1');
});

test('the split is offered again once the task is changed after the cap was reached', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
  w.s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('ph1','N-1','p1','held','split_waiting','split waiting','Waiting for the split.','template',?)").run(T0);
  assert.equal(nextSplitTask(w.s.db, 'p1', w.now())?.id, 'N-1', 'waiting for its split');
  for (let i = 0; i < ENV_FAILED_CAP; i++) w.job('split', 'env');
  assert.equal(w.row('split'), ENV_FAILED_CAP);
  assert.equal(nextSplitTask(w.s.db, 'p1', w.now()), undefined, 'stopped at the cap');
  w.change();
  assert.equal(w.row('split'), 0);
  assert.equal(nextSplitTask(w.s.db, 'p1', w.now())?.id, 'N-1');
});
