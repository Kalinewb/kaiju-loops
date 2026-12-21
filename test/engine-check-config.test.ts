// One reader of a project's check_config: the checks job and the whole-suite run both go through it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CHECK_TIMEOUT_S, buildPayload, readCheckConfig } from '../server/engine/payload.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';

const EMPTY = { full: [], timeout_s: DEFAULT_CHECK_TIMEOUT_S };

test('text that is not JSON, not an object, or empty gives no commands and the default timeout', () => {
  for (const text of ['{}', 'not json', 'null', '[]', '', '"x"', '7']) assert.deepEqual(readCheckConfig(text), EMPTY, text);
});

test('a timeout counts only as a number above 0', () => {
  assert.equal(readCheckConfig('{"timeout_s":90}').timeout_s, 90);
  assert.equal(readCheckConfig('{"timeout_s":"90"}').timeout_s, DEFAULT_CHECK_TIMEOUT_S);
  assert.equal(readCheckConfig('{"timeout_s":-5}').timeout_s, DEFAULT_CHECK_TIMEOUT_S);
  assert.equal(readCheckConfig('{"timeout_s":0}').timeout_s, DEFAULT_CHECK_TIMEOUT_S);
  assert.equal(readCheckConfig('{"timeout_s":null}').timeout_s, DEFAULT_CHECK_TIMEOUT_S);
});

test('a full list keeps plain text and {cmd, expect} and leaves out empty and other items', () => {
  const json = JSON.stringify({ full: ['npm run lint', { cmd: 'npm test', expect: 'exit1' }, { cmd: 'make' }, { cmd: 'x', expect: '' }, '  ', '', { cmd: '  ' }, { cmd: 5 }, 3, null, ['a']] });
  assert.deepEqual(readCheckConfig(json).full, [
    { cmd: 'npm run lint', expect: 'exit0' }, { cmd: 'npm test', expect: 'exit1' }, { cmd: 'make', expect: 'exit0' }, { cmd: 'x', expect: 'exit0' },
  ]);
  assert.deepEqual(readCheckConfig('{"full":"npm test"}').full, []);
});

test('a checks payload for a project whose check_config is damaged gives the default timeout instead of throwing', () => {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1','N-1',1,?)").run(T0);
  // The table refuses text that is not JSON, so a damaged value is written with the check switched off, as an old file might hold it.
  s.db.exec('PRAGMA ignore_check_constraints = ON');
  for (const text of ['not json', 'null', '{"timeout_s":"90"}', '{"timeout_s":120}']) {
    s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(text);
    const p = buildPayload(s.db, 'checks', 'N-1', 'a1') as { timeout_s: number };
    assert.equal(p.timeout_s, text.includes('120') ? 120 : DEFAULT_CHECK_TIMEOUT_S, text);
  }
});
