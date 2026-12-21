import test from 'node:test';
import assert from 'node:assert/strict';
import { isWordCode, words } from '../shared/words.ts';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, one, seedProject } from './helpers/engine.ts';

const CODES = ['green_main', 'repair_task', 'red_repair_merged', 'red_repair_open'];

// The texts batch.ts gave before they moved into the shared table, written out.
const BEFORE: Record<string, { tech: string; plain: string }> = {
  green_main: { tech: 'main line green again · was red since 01:22', plain: 'Notch: the tests pass again on its main line. Work goes on as usual.' },
  repair_task: { tech: 'repair: the full test run on the main line failed; this task\'s checks are the failing commands', plain: 'The tests fail on the main line. Find what broke them and make them pass again.' },
  red_repair_merged: { tech: 'red, no repair task: a repair merged after this run began, so the next run decides (one defect, one task)', plain: 'The tests still fail on the main line, but a repair was added while they ran, so the next run decides. Nothing needs you yet.' },
  red_repair_open: { tech: 'red, no new repair task: one repair task is already open', plain: 'The tests still fail on the main line. A repair is already being worked on, so no second one was added.' },
};

test('the four batch-run codes are in the shared table', () => {
  for (const code of CODES) assert.ok(isWordCode(code), code);
});

test('each gives exactly the texts the batch run gave before', () => {
  for (const code of CODES) {
    const w = words(code, { project: 'Notch', since: '01:22' });
    assert.equal(w.code, code);
    assert.equal(w.tech, BEFORE[code].tech);
    assert.equal(w.plain, BEFORE[code].plain);
  }
  assert.equal(words('green_main', { project: 'Notch' }).tech, 'main line green again · was red');
});

test('the plain texts hold no id, path or command', () => {
  for (const code of CODES) {
    const plain = words(code, { project: 'Notch', since: '01:22' }).plain;
    assert.doesNotMatch(plain, /\b[A-Z]{1,3}-\d+\b|\b[0-9a-f]{7,}\b|[A-Za-z0-9_.]\/[A-Za-z0-9_.]|\.\/|\bnpm\b|\bnode\b|\bgit\b|\.sh\b|--\w|\bexit\b|undefined/i, code);
  }
});

test('the event of a red result with a repair already open carries the shared words', (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const fails = [{ cmd: 'npm test', exit: 1 }];
  const first = startBatch(s.db, 'p1', 'sha-0', T0)!;
  assert.ok(applyBatchResult(s.db, first, { result: 'red', failures: fails }, T0 + 1000).repairTaskId);
  const second = startBatch(s.db, 'p1', 'sha-1', T0 + 10_000)!;
  applyBatchResult(s.db, second, { result: 'red', failures: fails }, T0 + 20_000);
  const ev = one<any>(s.db, "SELECT * FROM events WHERE kind='red' ORDER BY at DESC, rowid DESC LIMIT 1");
  assert.equal(ev.text_code, 'red_repair_open');
  assert.equal(ev.text_plain, words('red_repair_open').plain);
});
