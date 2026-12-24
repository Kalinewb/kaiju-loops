// One command checked twice with different expectations stays two checks, in the repair task and in the search.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import type { BatchFailure } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const fail = (cmd: string, expect?: string) => ({ cmd, ...(expect === undefined ? {} : { expect }), exit: 1 }) as BatchFailure;

/** One red run of a project at this stage; returns the repair task's checks, or those of the search for the breaking change. */
function checksAfterRed(stage: 'development' | 'maintained', failures: BatchFailure[], full?: unknown[]) {
  const s = setup(); const ctx = makeCtx(s.db, clock());
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: stage });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  if (full) s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full }));
  s.db.prepare('UPDATE machines SET test_slots=2 WHERE id=?').run(m.machine_id);
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha='sha1' WHERE id='N-2'").run(T0 - 1000);
  const id = startBatch(s.db, 'p1', 'sha1', T0 - 500)!;
  applyBatchResult(s.db, id, { result: 'red', failures }, T0 - 400);
  try {
    if (stage === 'development') {
      assert.equal(all(s.db, "SELECT id FROM tasks WHERE kind='repair'").length, 1);
      return JSON.parse(one<{ checks: string }>(s.db, "SELECT checks FROM tasks WHERE kind='repair'").checks) as unknown;
    }
    const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 0, free_test_slots: 1 })!;
    assert.equal(job.payload.kind, 'bisect');
    return (job.payload as { checks: unknown }).checks;
  } finally { s.close(); }
}

const EXIT = { cmd: 'npm test', expect: 'exit0' };
const TEXT = { cmd: 'npm test', expect: 'contains:all good' };
const LINT = { cmd: './lint.sh', expect: 'exit0' };

for (const stage of ['development', 'maintained'] as const) {
  const where = stage === 'development' ? 'the repair task' : 'the search';

  test(`${where} gets both expectations of one command, in the order of the report`, () => {
    assert.deepEqual(checksAfterRed(stage, [fail('npm test', 'exit0'), fail('npm test', 'contains:all good')]), [EXIT, TEXT]);
    assert.deepEqual(checksAfterRed(stage, [fail('npm test', 'contains:all good'), fail('npm test', 'exit0')]), [TEXT, EXIT]);
  });

  test(`${where} gets one check for the same command and expectation twice`, () => {
    assert.deepEqual(checksAfterRed(stage, [fail('npm test', 'contains:all good'), fail('npm test', 'contains:all good')]), [TEXT]);
  });

  test(`${where} counts a missing expectation, one that is not understood and exit0 as one check`, () => {
    assert.deepEqual(checksAfterRed(stage, [fail('npm test'), fail('npm test', 'whatever'), fail('npm test', 'contains:'), fail('npm test', 'exit0')]), [EXIT]);
  });

  test(`${where} keeps the order of the report with another command between the two`, () => {
    assert.deepEqual(checksAfterRed(stage, [fail('npm test', 'exit0'), fail('./lint.sh', 'exit0'), fail('npm test', 'contains:all good')]), [EXIT, LINT, TEXT]);
  });
}

test('a red run without a usable failure still gives the search the full commands, each once', () => {
  assert.deepEqual(checksAfterRed('maintained', [fail('  ')], ['npm test', './lint.sh', 'npm test']), [EXIT, LINT]);
});
