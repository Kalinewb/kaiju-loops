// A red run that lists no usable failing command: the bisect falls back to the project's whole-suite commands, or makes no job.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

function world(failures: string, checkConfig: unknown) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify(checkConfig));
  s.db.prepare('UPDATE machines SET test_slots=2 WHERE id=?').run(m.machine_id);
  ['sha0', 'sha1'].forEach((sha, i) => {
    addTask(s.db, `N-${i + 2}`, i + 2, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(T0 - 1000 * (10 - i), sha, `N-${i + 2}`);
  });
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1','sha1','sha0',?,?,'red',?)").run(T0 - 500, T0 - 400, failures);
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 0, free_test_slots: 1 });
  const jobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='bisect'");
  return { s, claim, jobs };
}

const FULL = { full: ['npm test', { cmd: 'npm run lint', expect: 'exit0' }, 'npm test'], timeout_s: 90 };
const WANT = [{ cmd: 'npm test', expect: 'exit0' }, { cmd: 'npm run lint', expect: 'exit0' }];

for (const [name, failures] of [['an empty list', '[]'], ['a JSON text that is not a list (the column only holds valid JSON)', '"not json"'], ['JSON that is not a list', '{}'], ['a list with no command', '[{"exit":1}]']] as const) {
  test(`failures that are ${name} give a job that runs the project's full commands`, (t) => {
    const w = world(failures, FULL); t.after(w.s.close);
    const job = w.claim()!;
    assert.equal(job.payload.kind, 'bisect');
    assert.deepEqual((job.payload as any).checks, WANT);
    assert.equal((job.payload as any).timeout_s, 90);
    assert.equal(w.jobs().length, 1);
  });
}

test('no usable failures and no full commands make no job, and the claim is null', (t) => {
  for (const cfg of [{ timeout_s: 90 }, { full: [] }, {}]) {
    const w = world('[]', cfg);
    assert.equal(w.claim(), null);
    assert.equal(w.jobs().length, 0);
    w.s.close();
  }
  void t;
});

test('usable failures win over the full commands', (t) => {
  const w = world(JSON.stringify([{ cmd: 'npm run e2e', expect: 'exit0' }]), FULL); t.after(w.s.close);
  assert.deepEqual((w.claim()!.payload as any).checks, [{ cmd: 'npm run e2e', expect: 'exit0' }]);
});
