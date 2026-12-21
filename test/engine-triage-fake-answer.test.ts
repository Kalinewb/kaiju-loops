// The fake provider's own triage answer is one the engine accepts for a bare task, and each run gets its own copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleRun } from '../runner/adapters/types.ts';
import { passThroughSpawner } from '../runner/process.ts';
import { PM_SCHEMA, applyTriage } from '../server/engine/roles/pm.ts';
import { setup } from './helpers/server.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { sh, tempDir } from './helpers/git.ts';

const triageRun = (cwd: string): RoleRun => ({
  runId: 'run-12345678', cwd, system: 's', prompt: 'Triage', model: 'fake-standard', effort: 'medium',
  access: { mode: 'read', writable: [], tools: ['read'], network: false }, budget: { maxSeconds: 60 }, output: { schema: PM_SCHEMA },
  env: {}, spawn: passThroughSpawner, signal: new AbortController().signal, log: () => {},
});
function repo(t: { after: (f: () => void) => void }) {
  const dir = tempDir('vibmngr-fake-answer-'); sh(dir, 'init', '-q', '-b', 'main'); t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the default answer takes a task with no checks and no files to ready', async (t) => {
  const dir = repo(t);
  const res = await fakeAdapter.run(triageRun(dir));
  assert.equal(res.state, 'ok');
  const answer = res.structured as { checks: unknown[]; files: string[] };
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock());
  seedProject(s.db, joinMachine(s.db).machine_id);
  addTask(s.db, 'N-2', 2, { stage: 'triage', checks: [], files: [] });
  const result = applyTriage(ctx, 'N-2', answer);
  assert.equal(result.ok, true);
  const task = one<any>(s.db, "SELECT * FROM tasks WHERE id='N-2'");
  assert.equal(task.stage, 'ready');
  assert.deepEqual(JSON.parse(task.checks), answer.checks);
  assert.deepEqual(JSON.parse(task.files), answer.files);
  assert.ok(answer.files.length > 0 && answer.checks.length > 0);
});

test('a caller changing one run\'s answer does not change the next default answer', async (t) => {
  const dir = repo(t);
  const first = (await fakeAdapter.run(triageRun(dir))).structured as any;
  const original = structuredClone(first);
  first.checks.push({ cmd: 'false', expect: 'exit0' });
  first.files.push('other.txt');
  first.priority = 'high';
  const second = (await fakeAdapter.run(triageRun(dir))).structured;
  assert.deepEqual(second, original);
  assert.notEqual(second, first);
});
