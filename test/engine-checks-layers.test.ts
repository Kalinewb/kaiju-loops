// The checks payload carries the project's layers that the stage asks for (shared/check-layers.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload } from '../server/engine/payload.ts';
import type { ChecksPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';

const CONFIG = JSON.stringify({
  static: ['npm run lint'], affects: [{ paths: ['web/*'], cmd: 'npm run web' }], full: [{ cmd: 'npm test', expect: 'exit0' }],
});
const lint = { cmd: 'npm run lint', expect: 'exit0' };
const web = { paths: ['web/*'], check: { cmd: 'npm run web', expect: 'exit0' } };
const all = { cmd: 'npm test', expect: 'exit0' };

function layersFor(stage: string, text: string, off = false) {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: stage as 'prototype' });
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1','N-1',1,?)").run(T0);
  if (off) s.db.exec('PRAGMA ignore_check_constraints = ON');
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(text);
  return (buildPayload(s.db, 'checks', 'N-1', 'a1') as ChecksPayload).layers;
}

test('a prototype gets the static layer only, a development project adds the affects rules, a maintained one the full layer', () => {
  assert.deepEqual(layersFor('prototype', CONFIG), { static: [lint], affects: [], full: [] });
  assert.deepEqual(layersFor('development', CONFIG), { static: [lint], affects: [web], full: [] });
  assert.deepEqual(layersFor('maintained', CONFIG), { static: [lint], affects: [], full: [all] });
});

test('an empty or damaged check_config gives three empty lists and never stops the payload', () => {
  const none = { static: [], affects: [], full: [] };
  for (const text of ['{}', 'not json', 'null', '{"static":"x","affects":[3,{"paths":"a"}],"full":{}}']) {
    for (const stage of ['prototype', 'development', 'maintained']) assert.deepEqual(layersFor(stage, text, true), none, `${stage} ${text}`);
  }
});
