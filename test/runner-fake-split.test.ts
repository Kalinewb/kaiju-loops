import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, rmSync } from 'node:fs';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleRun } from '../runner/adapters/types.ts';
import { passThroughSpawner } from '../runner/process.ts';
import { SPLIT_SCHEMA, readSplit } from '../server/engine/roles/split.ts';
import { sh, tempDir } from './helpers/git.ts';

function repo() { const dir = tempDir('vibmngr-fake-split-'); sh(dir, 'init', '-q', '-b', 'main'); return dir; }
const split = (cwd: string, script?: object, over: Partial<RoleRun> = {}): RoleRun => ({
  runId: 'run-12345678', cwd, system: 's', prompt: script ? `Split\nFAKE-SCRIPT: ${JSON.stringify(script)}\n` : 'Split', model: 'fake-standard', effort: 'medium',
  access: { mode: 'read', writable: [], tools: ['read'], network: false }, budget: { maxSeconds: 60 }, output: { schema: SPLIT_SCHEMA },
  env: {}, spawn: passThroughSpawner, signal: new AbortController().signal, log: () => {}, ...over,
});
const files = (dir: string) => readdirSync(dir).filter((f) => f !== '.git');

test('with no script a split run answers what readSplit accepts: two children on different files', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const res = await fakeAdapter.run(split(dir));
  assert.equal(res.state, 'ok');
  const read = readSplit(res.structured);
  assert.equal(read.ok, true);
  if (read.ok) {
    assert.equal(read.children.length, 2);
    assert.deepEqual(read.children.map((c) => c.files), [['fake-split-a.txt'], ['fake-split-b.txt']]);
    assert.deepEqual(read.children[0].checks, [{ cmd: 'true', expect: 'exit0' }]);
  }
  assert.equal((res.structured as any).can_split, true);
  assert.ok((res.structured as any).reason.length > 0);
});

test('a script with a split entry returns it unchanged, also inside the {build, review, triage, split} form', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answer = { can_split: false, reason: 'One file does it all.', children: [] };
  assert.deepEqual((await fakeAdapter.run(split(dir, { split: answer }))).structured, answer);
  const both = await fakeAdapter.run(split(dir, { build: { files: [{ path: 'x.txt', content: 'x' }] }, review: { verdict: { pass: false } }, triage: { decision: 'now' }, split: answer }));
  assert.deepEqual(both.structured, answer);
  const noSplit = await fakeAdapter.run(split(dir, { build: {} }));
  assert.equal((noSplit.structured as any).can_split, true, 'a script without a split entry gives the default');
  assert.equal(readSplit(noSplit.structured).ok, true);
});

test('a script with only a triage entry still answers a split run with the default', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const script of [{ triage: { decision: 'never' } }, { build: {}, triage: { decision: 'never' } }]) {
    const res = await fakeAdapter.run(split(dir, script));
    assert.equal(readSplit(res.structured).ok, true);
    assert.equal((res.structured as any).children.length, 2);
  }
});

test('two split runs give different objects, so a caller that changes one cannot change the next', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = (await fakeAdapter.run(split(dir))).structured as any;
  a.children[0].files.push('changed.txt'); a.children.pop();
  const b = (await fakeAdapter.run(split(dir))).structured as any;
  assert.notEqual(a, b);
  assert.equal(b.children.length, 2);
  assert.deepEqual(b.children[0].files, ['fake-split-a.txt']);
  const answer = { can_split: true, reason: 'r', children: [] as unknown[] };
  const s1 = (await fakeAdapter.run(split(dir, { split: answer }))).structured as any;
  s1.reason = 'changed';
  const viaEnv = (await fakeAdapter.run(split(dir, undefined, { env: { VIBMNGR_FAKE_SCRIPT: JSON.stringify({ split: answer }) } }))).structured as any;
  assert.equal(viaEnv.reason, 'r');
});

test('limit, error and abort scripts behave for split as for any run', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const limit = await fakeAdapter.run(split(dir, { state: 'limit', limit: { window: 'week', resetsAt: 123 } }));
  assert.equal(limit.state, 'limit'); assert.equal(limit.limit?.window, 'week'); assert.equal(limit.limit?.resetsAt, 123); assert.equal(limit.structured, undefined);
  const err = await fakeAdapter.run(split(dir, { state: 'error', text: 'boom' }));
  assert.equal(err.state, 'error'); assert.equal(err.text, 'boom'); assert.equal(err.structured, undefined);
  const ac = new AbortController(); ac.abort();
  assert.equal((await fakeAdapter.run(split(dir, {}, { signal: ac.signal }))).state, 'aborted');
});

test('a split run writes and commits nothing', async (t) => {
  const dir = repo(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  await fakeAdapter.run(split(dir));
  await fakeAdapter.run(split(dir, { files: [{ path: 'x.txt', content: 'x' }], split: { can_split: false } }));
  assert.deepEqual(files(dir), []);
  assert.throws(() => sh(dir, 'rev-parse', 'HEAD'), 'no commit was made');
  assert.equal(sh(dir, 'status', '--porcelain'), '');
});
