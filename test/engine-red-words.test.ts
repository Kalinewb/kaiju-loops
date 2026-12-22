import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import type { BatchFailure } from '../server/engine/batch.ts';
import type { ProjectStage } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, one, seedProject } from './helpers/engine.ts';

const FAILS: BatchFailure[] = [{ cmd: 'npm test', exit: 1 }];

function world(projectStage: ProjectStage = 'development') {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const start = (at: number) => startBatch(s.db, 'p1', 'sha-' + at, at)!;
  const red = (id: string, at: number) => applyBatchResult(s.db, id, { result: 'red', failures: FAILS }, at);
  const plain = () => one<{ red_plain: string }>(s.db, "SELECT red_plain FROM projects WHERE id='p1'").red_plain;
  return { s, start, red, plain };
}

const HEAD = String.raw`^Notch: the tests fail on its main line since \d\d:\d\d\. `;
const BUILDING = new RegExp(HEAD + String.raw`1 check fails\. Only Critical tasks run until it works again; a repair is being built\.$`);

test('a red run that makes a repair says it is being built', (t) => {
  const w = world(); t.after(w.s.close);
  assert.ok(w.red(w.start(T0), T0 + 1000).repairTaskId);
  assert.match(w.plain(), BUILDING);
});

test('a red run with a repair already open still says it is being built', (t) => {
  const w = world(); t.after(w.s.close);
  w.red(w.start(T0), T0 + 1000);
  assert.equal(w.red(w.start(T0 + 2000), T0 + 3000).repairTaskId, undefined);
  assert.match(w.plain(), BUILDING);
});

test('a red run with a repair merged during it says the next run checks it', (t) => {
  const w = world(); t.after(w.s.close);
  const repairId = w.red(w.start(T0), T0 + 1000).repairTaskId!;
  const id = w.start(T0 + 2000);
  w.s.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, merged_sha='sha-fix' WHERE id=?").run(T0 + 2500, repairId);
  assert.equal(w.red(id, T0 + 3000).repairTaskId, undefined);
  assert.match(w.plain(), new RegExp(HEAD + String.raw`1 check fails\. Only Critical tasks run until it works again; a repair has just been merged and the next test run checks it\.$`));
});

test('a maintained project says what waits, what still merges and what happens to the change that broke it', (t) => {
  const w = world('maintained'); t.after(w.s.close);
  w.red(w.start(T0), T0 + 1000);
  assert.match(w.plain(), new RegExp(HEAD + String.raw`New tasks wait, except Critical ones and repairs\. Changes already being built can still be merged\. The change that broke it is looked for, and taken out when it can be found\.$`));
});
