// A bisect's ending is the runner's last step code as it is: no code is rewritten to 'error' on the way in. The report route
// is what refuses a code that is not a way a bisect ends, so a code that ever got past it would show, not be hidden.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJob, leaseJob } from '../server/engine/jobs.ts';
import { finishBisect } from '../server/engine/bisect-finish.ts';
import { finishWork } from '../server/engine/report.ts';
import { Outbox } from '../server/engine/context.ts';
import { BISECT_CODES, words } from '../shared/words.ts';
import { HttpError } from '../server/http/errors.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: 'maintained' });
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  c.tick(5000);
  const job = () => {
    const id = createJob(s.db, { kind: 'bisect', projectId: 'p1', machineId: m.machine_id, payload: {
      kind: 'bisect', project: { id: 'p1', key: 'N', name: 'Notch', repo_url: null, main_branch: 'main' }, green: 'g0', red: 'a'.repeat(40),
      merged: [{ task_id: 'N-2', from: 'g0', sha: 'sha0' }], checks: [{ cmd: 'npm test', expect: 'exit0' }], timeout_s: 60,
    } }, c.now);
    leaseJob(s.db, id, c.now, ctx.leaseMs);
    return id;
  };
  const ended = () => all<any>(s.db, "SELECT * FROM events WHERE task_id IS NULL AND kind IN ('red','reverted') ORDER BY rowid");
  return { s, c, ctx, m, job, ended };
}
const lastStep = (code: string) => ({ outcome: 'done' as const, culprit: null, revert_sha: null, suspects: [] as string[], outcomes: [{ code: 'flaky', tech: 'first' }, { code, tech: 'the runner said so' }] });

for (const code of BISECT_CODES) {
  test(`a finished bisect whose last step is '${code}' is recorded with that code and its own wording`, (t) => {
    const w = world(); t.after(w.s.close);
    const row = one<any>(w.s.db, 'SELECT * FROM jobs WHERE id=?', w.job());
    finishBisect(w.ctx, new Outbox(), row, { result: lastStep(code) });
    const [ev] = w.ended();
    assert.equal(w.ended().length, 1);
    assert.equal(ev.text_code, code);
    assert.equal(ev.text_plain, words(code, { detail: 'the runner said so' }).plain);
    assert.equal(ev.text_tech, words(code, { detail: 'the runner said so' }).tech);
  });
}

test('a last step code that is not a way a bisect ends is written as it came, with the unknown-code wording, not hidden as an error', (t) => {
  const w = world(); t.after(w.s.close);
  const row = one<any>(w.s.db, 'SELECT * FROM jobs WHERE id=?', w.job());
  finishBisect(w.ctx, new Outbox(), row, { result: lastStep('something_new') as never });
  const [ev] = w.ended();
  assert.equal(ev.text_code, 'something_new');
  assert.equal(ev.text_plain, words('something_new').plain);
  assert.notEqual(ev.text_code, 'error');
});

test('through the report path an off-list step code is still refused with 400, writes no event and leaves the job open', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.job();
  assert.throws(() => finishWork(w.ctx, w.m.machine_id, id, { result: lastStep('something_new') } as never),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.message.endsWith('Nothing was changed.'));
  assert.equal(w.ended().length, 0);
  assert.equal(one<any>(w.s.db, 'SELECT * FROM jobs WHERE id=?', id).state, 'leased');
});
