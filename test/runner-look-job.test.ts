// A look-around on a machine: a read-only run on a throwaway checkout, with file text in the prompt for an AI that cannot open files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter, readScript } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { LOOK_TEXT_MAX, runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { parseEvent } from '../shared/runner-api.ts';
import type { LookPayload, RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const SCHEMA = { title: 'look', type: 'object', required: ['findings_found'], properties: { findings_found: { type: 'array' } } };
const reads: ProviderAdapter = { ...fakeAdapter, capabilities: { ...fakeAdapter.capabilities, edits: false, shell: false } };

function setup(t: { after(fn: () => void): void }, base: ProviderAdapter = fakeAdapter, over: Partial<LookPayload> = {}) {
  const remote = makeRemote(); const root = tempDir('vibmngr-look-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const events: RunnerEvent[] = [];
  const runs: RoleRun[] = [];
  const spy: ProviderAdapter = { ...base, run: (r) => { runs.push(r); return base.run(r); } };
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: (e) => { events.push(e); }, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const payload: LookPayload = {
    kind: 'role', role_name: 'look', person_id: 'person-1',
    project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' },
    prompt: 'Look around.', schema: SCHEMA, role: { provider_kind: 'fake', model: 'fake-standard', tier: 'standard', effort: 'medium' },
    max_seconds: 30, max_usd: null, files: [], ...over,
  };
  return { env, events, runs, payload, remote };
}

test('a look job reads only, on a checkout that is gone afterwards, and is kept as a look', async (t) => {
  const s = setup(t, fakeAdapter, { instructions: 'Watch the sign-in page.' });
  const res = await runJob(s.env, s.payload);
  assert.deepEqual(res, { outcome: 'ok', answer: { findings_found: [] } });
  const [run] = s.runs;
  assert.equal(run!.access.mode, 'read'); assert.deepEqual(run!.access.writable, []); assert.deepEqual(run!.access.tools, ['read']);
  assert.equal(existsSync(run!.cwd), false);
  assert.match(run!.system, /report what you find/);
  assert.match(run!.system, /The owner wrote this for you:\nWatch the sign-in page\./);
  const kept = s.events.filter((e) => e.kind === 'model_run');
  assert.equal(kept.length, 1);
  assert.equal((kept[0] as { data: { role: string } }).data.role, 'look');
});

test('an adapter that can open files gets no file text', async (t) => {
  const s = setup(t, fakeAdapter, { files: ['README.md'] });
  await runJob(s.env, s.payload);
  assert.equal(s.runs[0]!.prompt, 'Look around.');
});

test('an adapter that cannot edit gets the listed files, or the tracked ones when none are listed', async (t) => {
  const listed = setup(t, reads, { files: ['src/a.txt', 'gone.txt'] });
  pushCommit(listed.remote.remote, { 'src/a.txt': 'alpha text\n', 'src/b.txt': 'beta text\n' }, 'Add files');
  await runJob(listed.env, listed.payload);
  const one = listed.runs[0]!.prompt;
  assert.ok(one.startsWith('Look around.'));
  assert.match(one, /=== src\/a\.txt ===\nalpha text/);
  assert.doesNotMatch(one, /beta text|# Project|gone\.txt|size limit/);

  const all = setup(t, reads);
  pushCommit(all.remote.remote, { 'src/b.txt': 'beta text\n' }, 'Add a file');
  await runJob(all.env, all.payload);
  assert.match(all.runs[0]!.prompt, /=== README\.md ===\n# Project/);
  assert.match(all.runs[0]!.prompt, /=== src\/b\.txt ===\nbeta text/);
});

test('binary files, links and paths that leave the checkout are not in the prompt', async (t) => {
  const s = setup(t, reads);
  const outside = join(s.remote.root, 'outside.txt');
  writeFileSync(outside, 'SECRET-OUTSIDE\n');
  const work = tempDir('vibmngr-look-work-');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  sh(work, 'clone', '-q', s.remote.remote, '.');
  writeFileSync(join(work, 'image.bin'), Buffer.from([66, 73, 78, 0, 1, 2]));
  writeFileSync(join(work, 'latin.bin'), Buffer.from([66, 73, 78, 0xff, 0xfe]));
  symlinkSync(outside, join(work, 'link.txt'));
  sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'Odd files'); sh(work, 'push', '-q', 'origin', 'HEAD:main');
  for (const files of [[], ['image.bin', 'latin.bin', 'link.txt', '../outside.txt', '../../../../../outside.txt', outside, '.git', 'README.md']]) {
    await runJob(s.env, { ...s.payload, files });
    const prompt = s.runs.at(-1)!.prompt;
    assert.match(prompt, /# Project/);
    assert.doesNotMatch(prompt, /SECRET-OUTSIDE|image\.bin|latin\.bin|link\.txt|\.\.\/|BIN|gitdir/);
  }
});

test('file text over the limit is cut, and the prompt says so', async (t) => {
  const s = setup(t, reads);
  const big: Record<string, string> = {};
  for (let i = 0; i < 6; i++) big[`big${i}.txt`] = 'ä'.repeat(100_000);
  pushCommit(s.remote.remote, big, 'Big files');
  await runJob(s.env, s.payload);
  const prompt = s.runs[0]!.prompt;
  assert.ok(prompt.length < LOOK_TEXT_MAX + 1000, `the prompt has ${prompt.length} characters`);
  assert.match(prompt, /the rest of this file is left out for size/);
  assert.match(prompt, /because of the size limit: \d+ file\(s\) are cut short and [1-9]\d* more are not included/);
});

test('the sample adapter answers a look in each form', async () => {
  const answer = { findings_found: [{ title: 'A thing' }] };
  const run = (script?: unknown): RoleRun => ({
    runId: crypto.randomUUID(), cwd: '.', system: '', prompt: 'Look.', model: 'fake-standard', effort: 'medium', access: { mode: 'read', writable: [], tools: ['read'], network: false },
    output: { schema: SCHEMA }, budget: { maxSeconds: 30 }, env: script === undefined ? {} : { VIBMNGR_FAKE_SCRIPT: JSON.stringify(script) },
    signal: new AbortController().signal, log: () => {}, spawn: (() => { throw new Error('no process expected'); }) as never,
  });
  assert.deepEqual((await fakeAdapter.run(run())).structured, { findings_found: [] });
  assert.deepEqual((await fakeAdapter.run(run({ build: {}, review: {} }))).structured, { findings_found: [] });
  for (const script of [{ look: answer }, { build: {}, look: answer }, { build: {}, look: { look: answer } }]) {
    assert.deepEqual((await fakeAdapter.run(run(script))).structured, answer, JSON.stringify(script));
  }
  const limited = await fakeAdapter.run(run({ build: {}, look: { state: 'limit', limit: { window: 'week', resetsAt: 9 } } }));
  assert.equal(limited.state, 'limit'); assert.equal(limited.limit?.resetsAt, 9);
  assert.deepEqual(readScript(run({ build: {} })), {});
});

test('the boundary accepts a model run of a look and still refuses an unknown role', () => {
  const data = { role: 'look', provider_kind: 'fake', model_id: 'm', effort: 'low', started_at: 1, ended_at: 2, cost_usd: 0, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' };
  assert.equal(parseEvent({ id: crypto.randomUUID(), kind: 'model_run', data }).ok, true);
  assert.equal(parseEvent({ id: crypto.randomUUID(), kind: 'model_run', data: { ...data, role: 'janitor' } }).ok, false);
});
