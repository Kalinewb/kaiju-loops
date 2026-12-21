import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, rmSync } from 'node:fs';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleRun } from '../runner/adapters/types.ts';
import { passThroughSpawner } from '../runner/process.ts';
import { PM_SCHEMA } from '../server/engine/roles/pm.ts';
import { sh, tempDir } from './helpers/git.ts';

function repo() { const dir = tempDir('vibmngr-fake-triage-'); sh(dir, 'init', '-q', '-b', 'main'); return dir; }
const triage = (cwd: string, script?: object, over: Partial<RoleRun> = {}): RoleRun => ({
  runId: 'run-12345678', cwd, system: 's', prompt: script ? `Triage\nFAKE-SCRIPT: ${JSON.stringify(script)}\n` : 'Triage', model: 'fake-standard', effort: 'medium',
  access: { mode: 'read', writable: [], tools: ['read'], network: false }, budget: { maxSeconds: 60 }, output: { schema: PM_SCHEMA },
  env: {}, spawn: passThroughSpawner, signal: new AbortController().signal, log: () => {}, ...over,
});
const files = (dir: string) => readdirSync(dir).filter((f) => f !== '.git');

test('with no script a triage run with read access answers with every PM_SCHEMA field, each allowed', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const res = await fakeAdapter.run(triage(dir));
  assert.equal(res.state, 'ok');
  const a = res.structured as Record<string, any>;
  const props = PM_SCHEMA.properties as Record<string, any>;
  assert.deepEqual(Object.keys(a).sort(), Object.keys(props).sort());
  for (const k of ['decision', 'size', 'risk', 'priority']) assert.ok(props[k].enum.includes(a[k]), `${k} is allowed`);
  assert.equal(typeof a.priority_reason, 'string'); assert.ok(a.priority_reason.length > 0);
  assert.deepEqual(a.checks, [{ cmd: 'true', expect: 'exit0' }]);
  assert.deepEqual(a.files, ['fake-triage.txt']);
});

test('a script with a triage entry returns it unchanged, also inside the {build, review, triage} form', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answer = { decision: 'never', size: 'L', risk: 'high', priority: 'low', priority_reason: 'A duplicate.', checks: [], files: ['a/**'] };
  assert.deepEqual((await fakeAdapter.run(triage(dir, { triage: answer }))).structured, answer);
  const both = await fakeAdapter.run(triage(dir, { build: { files: [{ path: 'x.txt', content: 'x' }] }, review: { verdict: { pass: false } }, triage: answer }));
  assert.deepEqual(both.structured, answer);
  const other = await fakeAdapter.run(triage(dir, { build: {} }));
  assert.equal((other.structured as any).decision, 'now', 'a script without a triage entry gives the default');
});

test('limit, error and abort scripts behave for triage as for any run', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const limit = await fakeAdapter.run(triage(dir, { state: 'limit', limit: { window: 'week', resetsAt: 123 } }));
  assert.equal(limit.state, 'limit'); assert.equal(limit.limit?.window, 'week'); assert.equal(limit.limit?.resetsAt, 123); assert.equal(limit.structured, undefined);
  const err = await fakeAdapter.run(triage(dir, { state: 'error', text: 'boom' }));
  assert.equal(err.state, 'error'); assert.equal(err.text, 'boom');
  const ac = new AbortController(); ac.abort();
  assert.equal((await fakeAdapter.run(triage(dir, {}, { signal: ac.signal }))).state, 'aborted');
  const viaEnv = await fakeAdapter.run(triage(dir, undefined, { env: { VIBMNGR_FAKE_SCRIPT: JSON.stringify({ triage: { decision: 'later' } }) } }));
  assert.equal((viaEnv.structured as any).decision, 'later');
});

test('a triage run writes and commits nothing', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  await fakeAdapter.run(triage(dir));
  await fakeAdapter.run(triage(dir, { files: [{ path: 'x.txt', content: 'x' }], triage: { decision: 'now' } }));
  assert.deepEqual(files(dir), []);
  assert.throws(() => sh(dir, 'rev-parse', 'HEAD'), 'no commit was made');
  assert.equal(sh(dir, 'status', '--porcelain'), '');
});
