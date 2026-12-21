import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdapter, readScript } from '../runner/adapters/fake.ts';
import { defaultAdapters, registryOf } from '../runner/adapters/index.ts';
import type { RoleRun } from '../runner/adapters/types.ts';
import { passThroughSpawner } from '../runner/process.ts';
import { BUILD_SCHEMA, REVIEW_SCHEMA } from '../runner/jobs.ts';
import { sh, tempDir } from './helpers/git.ts';

function repo() { const dir = tempDir('vibmngr-fake-'); sh(dir, 'init', '-q', '-b', 'main'); return dir; }
const base = (cwd: string, over: Partial<RoleRun> = {}): RoleRun => ({
  runId: 'run-12345678', cwd, system: 's', prompt: 'do it', model: 'fake-standard', effort: 'medium',
  access: { mode: 'write', writable: [cwd], tools: ['read', 'edit', 'shell'], network: false }, budget: { maxSeconds: 60 }, output: { schema: BUILD_SCHEMA },
  env: {}, spawn: passThroughSpawner, signal: new AbortController().signal, log: () => {}, ...over,
});
const withScript = (cwd: string, script: object, over: Partial<RoleRun> = {}) => base(cwd, { prompt: `Task\nFAKE-SCRIPT: ${JSON.stringify(script)}\nmore`, ...over });

test('a build writes the files and commits them, and reports cost and tokens', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logged: string[] = [];
  const res = await fakeAdapter.run(withScript(dir, { files: [{ path: 'sub/built.txt', content: 'hello\n' }], commit: 'Add built', usage: { tokensIn: 500, tokensOut: 70, costUsd: 0.5 } }, { log: (c) => logged.push(c) }));
  assert.equal(res.state, 'ok');
  assert.equal(readFileSync(join(dir, 'sub', 'built.txt'), 'utf8'), 'hello\n');
  assert.equal(sh(dir, 'log', '-1', '--format=%s'), 'Add built');
  assert.deepEqual({ in: res.usage.tokensIn, out: res.usage.tokensOut, cost: res.usage.costUsd, est: res.usage.costEstimated }, { in: 500, out: 70, cost: 0.5, est: false });
  assert.ok(logged.join('').includes('committed'));
  assert.ok(res.durationMs >= 0);
});

test('with no script a build still writes one file and commits it', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const res = await fakeAdapter.run(base(dir));
  assert.equal(res.state, 'ok'); assert.equal(sh(dir, 'rev-list', '--count', 'HEAD'), '1'); assert.ok(existsSync(join(dir, 'fake-run-1234.txt')));
});

test('commit:false leaves the files uncommitted, and a script can ask the owner a question', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const res = await fakeAdapter.run(withScript(dir, { files: [{ path: 'a.txt', content: 'a' }], commit: false, needsYou: 'Which database?' }));
  assert.equal(res.state, 'ok'); assert.deepEqual((res.structured as any).needs_you, 'Which database?');
  assert.throws(() => sh(dir, 'rev-parse', 'HEAD'), 'no commit was made');
});

test('a review returns a structured verdict', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pass = await fakeAdapter.run(base(dir, { output: { schema: REVIEW_SCHEMA }, access: { mode: 'read', writable: [], tools: ['read'], network: false } }));
  assert.equal(pass.state, 'ok'); assert.equal((pass.structured as any).pass, true); assert.deepEqual((pass.structured as any).findings, []);
  const block = await fakeAdapter.run(withScript(dir, { review: { verdict: { pass: false, summary: 'Unsafe', findings: [{ severity: 'blocking', text: 'Drops a table' }] } }, build: {} }, { output: { schema: REVIEW_SCHEMA } }));
  assert.equal((block.structured as any).pass, false); assert.equal((block.structured as any).findings[0].text, 'Drops a table');
  assert.equal(pass.usage.costEstimated, false); assert.deepEqual(pass.limitsSeen, [{ window: 'five_hour', usedPct: 12 }]);
});

test('one script can steer both roles: the review reads its own part and the build its own', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = { build: { files: [{ path: 'b.txt', content: 'b' }] }, review: { verdict: { pass: false } } };
  const built = await fakeAdapter.run(withScript(dir, script));
  assert.ok(existsSync(join(dir, 'b.txt'))); assert.equal(built.state, 'ok');
  const reviewed = await fakeAdapter.run(withScript(dir, script, { output: { schema: REVIEW_SCHEMA } }));
  assert.equal((reviewed.structured as any).pass, false);
});

test('it can simulate a limit, an error, a timeout and an environment failure', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const limit = await fakeAdapter.run(withScript(dir, { state: 'limit', limit: { window: 'week', resetsAt: 1_900_000_000_000 } }));
  assert.equal(limit.state, 'limit'); assert.equal(limit.limit?.window, 'week'); assert.equal(limit.limit?.resetsAt, 1_900_000_000_000); assert.equal(limit.limitsSeen[0].usedPct, 100);
  for (const state of ['error', 'timeout', 'budget', 'aborted', 'env_failed'] as const) assert.equal((await fakeAdapter.run(withScript(dir, { state }))).state, state);
  assert.equal((await fakeAdapter.run(withScript(dir, { state: 'error' }))).exitCode, 1);
  assert.equal(existsSync(join(dir, '.git', 'index')), false, 'a simulated failure changes nothing');
});

test('the script may come from the environment, and a broken script is an error, not a crash', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fromEnv = await fakeAdapter.run(base(dir, { env: { VIBMNGR_FAKE_SCRIPT: JSON.stringify({ state: 'timeout' }) } }));
  assert.equal(fromEnv.state, 'timeout');
  const broken = await fakeAdapter.run(base(dir, { prompt: 'FAKE-SCRIPT: {not json' }));
  assert.equal(broken.state, 'error'); assert.match(broken.text, /not valid JSON/);
  assert.deepEqual(readScript({ env: {}, prompt: 'nothing here', output: undefined }), {});
  assert.ok('problem' in (readScript({ env: {}, prompt: 'FAKE-SCRIPT: [1]', output: undefined }) as object));
});

test('it never writes outside its folder, and it will not build without permission to write', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = await fakeAdapter.run(withScript(dir, { files: [{ path: '../escape.txt', content: 'x' }] }));
  assert.equal(out.state, 'error'); assert.equal(existsSync(join(dir, '..', 'escape.txt')), false);
  const ro = await fakeAdapter.run(base(dir, { access: { mode: 'read', writable: [], tools: ['read'], network: false } }));
  assert.equal(ro.state, 'error');
});

test('a run that is already aborted ends aborted; the delay can be cut short', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ac = new AbortController(); ac.abort();
  assert.equal((await fakeAdapter.run(withScript(dir, { delayMs: 5000 }, { signal: ac.signal }))).state, 'aborted');
});

test('the adapter follows the contract: models by tier, a check with both wordings, and the registry finds it by kind', async () => {
  assert.deepEqual(fakeAdapter.models().map((m) => m.tier), ['small', 'standard', 'strong']);
  const c = await fakeAdapter.check({});
  assert.equal(c.ok, true); assert.ok(c.tech && c.plain);
  assert.equal(fakeAdapter.kind, 'fake'); assert.equal(fakeAdapter.capabilities.edits, true);
  const reg = defaultAdapters();
  assert.equal(reg.get('fake'), fakeAdapter); assert.equal(reg.get('claude-code')?.kind, 'claude-code'); assert.deepEqual(reg.kinds(), ['fake', 'claude-code', 'openai-compat']);
  assert.equal(registryOf([fakeAdapter, { ...fakeAdapter, kind: 'other' }]).all().length, 2);
});
