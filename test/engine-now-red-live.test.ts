// GET /api/now words the red line from what is true when it is read, not from what was true at the last test run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import type { BatchFailure } from '../server/engine/batch.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { ProjectStage } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';

const FAILS: BatchFailure[] = [{ cmd: 'npm test', exit: 1 }];
const BUILDING = /1 check fails\. Only Critical tasks run until it works again; a repair is being built\.$/;
const MERGED = /1 check fails\. Only Critical tasks run until it works again; a repair has just been merged and the next test run checks it\.$/;
const NONE = /1 check fails\. Only Critical tasks run until it works again; no repair is being built yet\.$/;
const NO_TASK = /There is no task to repair it yet\.$/;

async function world(t: { after: (f: () => void) => void }, projectStage: ProjectStage = 'development') {
  const s = setup({ app: { now: () => T0 + 60_000 } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const red = (at: number) => applyBatchResult(s.db, startBatch(s.db, 'p1', 'sha-' + at, at)!, { result: 'red', failures: FAILS }, at + 100);
  const line = async () => {
    const r = await s.call('GET', `/api/now?since=${T0}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const [only] = (r.json as NowAnswer).red;
    assert.ok(only);
    for (const w of [only.status, only.why]) {
      assert.ok(w.tech.trim() && w.plain.trim(), 'both wordings');
      assert.doesNotMatch(w.plain, /N-\d|npm test/);
    }
    return only;
  };
  return { db: s.db, red, line };
}

test('after a red run the line says a repair is being built', async (t) => {
  const w = await world(t);
  w.red(T0);
  assert.match((await w.line()).status.plain, BUILDING);
});

test('after the repair merges, with no new run, it says the next run checks it', async (t) => {
  const w = await world(t);
  const id = w.red(T0).repairTaskId!;
  w.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, merged_sha='sha-fix' WHERE id=?").run(T0 + 500, id);
  const { status, why } = await w.line();
  assert.match(status.plain, MERGED);
  assert.match(status.tech, /a repair merged during the run, the next run decides$/);
  assert.match(why.plain, NO_TASK);
});

test('after the repair is dropped it says none is being built, until a later red run makes a new one', async (t) => {
  const w = await world(t);
  const id = w.red(T0).repairTaskId!;
  w.db.prepare("UPDATE tasks SET stage='dropped' WHERE id=?").run(id);
  const dropped = await w.line();
  assert.match(dropped.status.plain, NONE);
  assert.match(dropped.status.tech, / · no open repair task$/);
  assert.match(dropped.why.plain, NO_TASK);

  assert.ok(w.red(T0 + 1000).repairTaskId);
  const again = await w.line();
  assert.match(again.status.plain, BUILDING);
  assert.match(again.why.plain, /is there to repair it\.$/);
});

test('a maintained project says under Why what happens to the change that broke it', async (t) => {
  const w = await world(t, 'maintained');
  w.red(T0);
  const { why } = await w.line();
  assert.match(why.plain, /The change that broke it is looked for, and taken out when it can be found\.$/);
  assert.doesNotMatch(why.plain, /no task to repair/);
});
