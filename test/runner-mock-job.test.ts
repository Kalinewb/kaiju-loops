// The mock's job on a machine: a 'mock' role payload has no repository, so it runs in an empty folder of the runner's own that is gone afterwards, and its model run is kept as the product manager's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { MOCK_SCHEMA, readMock } from '../server/engine/roles/mock.ts';
import { lockedMock } from '../shared/locked-mock.ts';
import { parseEvent } from '../shared/runner-api.ts';
import type { MockPayload, RunnerEvent } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

const SCRIPTED = { mock: { css: 'p{}', screens: [{ id: 'one', title: 'One', html: '<p>x</p>' }], added: [] } };

/** An adapter that answers like the fake one with this script. */
const scripted = (script: unknown): ProviderAdapter => ({ ...fakeAdapter, run: (r) => fakeAdapter.run({ ...r, env: { ...r.env, VIBMNGR_FAKE_SCRIPT: JSON.stringify(script) } }) });

function setup(t: { after(fn: () => void): void }, adapter: ProviderAdapter = fakeAdapter, repo_url: string | null = '') {
  const root = tempDir('vibmngr-mock-home-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events: RunnerEvent[] = [];
  const runs: { run: RoleRun; entries: string[]; real: string }[] = [];
  const spy: ProviderAdapter = {
    ...adapter,
    run: (r) => { runs.push({ run: r, entries: readdirSync(r.cwd), real: realpathSync(r.cwd) }); return adapter.run(r); },
  };
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: (e) => { events.push(e); }, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const payload: MockPayload = {
    kind: 'role', role_name: 'mock', person_id: null, provider_id: 'pr1',
    project: { id: 'p1', key: 'N', name: 'Idea', repo_url, main_branch: 'main' },
    prompt: 'Make the mock.', schema: MOCK_SCHEMA, role: { provider_kind: 'fake', model: 'fake-standard', tier: 'standard', effort: 'medium' },
    max_seconds: 30, max_usd: null,
  };
  /** The one run was in an empty folder inside the runner's home, and nothing of it is left. */
  const assertThrownAway = () => {
    assert.equal(runs.length, 1);
    const { run, entries, real } = runs[0]!;
    assert.deepEqual(entries, []);
    assert.ok(real.startsWith(realpathSync(root) + sep), `${real} is not inside the runner's home`);
    assert.equal(existsSync(run.cwd), false);
    assert.deepEqual(readdirSync(join(root, 'talks')), []);
  };
  return { env, root, events, runs, payload, assertThrownAway };
}

for (const [name, url] of [['empty', ''], ['missing', '/no/such/repository.git'], ['not set', null]] as const) {
  test(`a mock job whose repository address is ${name} answers with a mock that can be used, and nothing is cloned`, async (t) => {
    const s = setup(t, fakeAdapter, url);
    const res = await runJob(s.env, s.payload);
    assert.equal(res.outcome, 'ok');
    const read = readMock((res as { answer: unknown }).answer);
    assert.ok(read.ok);
    assert.deepEqual([read.mock.screens.length, read.mock.added.length], [2, 1]);
    assert.match(lockedMock({ title: 'Idea', mock: read.mock, removed: [] }), /<section class="vm-screen"/);
    s.assertThrownAway();
    assert.equal(existsSync(join(s.root, 'repos')), false);
    assert.equal(existsSync(join(s.root, 'worktrees')), false);
  });
}

test('the answer comes back as it was, in every form of script, and another shape is not judged here', async (t) => {
  const answers = [SCRIPTED, { mock: 'none today' }, { mock: null }, { mock: [], extra: true }];
  for (const answer of answers) {
    for (const script of [{ mock: answer }, { build: {}, review: {}, mock: answer }, { build: {}, mock: { text: 'x', mock: answer } }]) {
      const s = setup(t, scripted(script));
      assert.deepEqual(await runJob(s.env, s.payload), { outcome: 'ok', answer }, JSON.stringify(script));
      s.assertThrownAway();
    }
  }
  const other = setup(t, scripted({ build: {}, review: {} }));
  const res = await runJob(other.env, other.payload);
  assert.equal(readMock((res as { answer: unknown }).answer).ok, true);
});

test('the run reads only, writes nowhere, has no network, and is told to draw screens', async (t) => {
  const s = setup(t);
  await runJob(s.env, s.payload);
  const { run } = s.runs[0]!;
  assert.equal(run.access.mode, 'read');
  assert.deepEqual(run.access.writable, []);
  assert.equal(run.access.network, false);
  assert.match(run.system, /designer who draws example screens/);
  assert.match(run.system, /write no program/);
  assert.match(run.system, /only with the data/);
  assert.doesNotMatch(run.system, /product manager|main line/);
});

test('the cost is reported once, as the product manager\'s, and passes the boundary', async (t) => {
  const s = setup(t);
  await runJob(s.env, s.payload);
  const reports = s.events.filter((e) => e.kind === 'model_run');
  assert.equal(reports.length, 1);
  assert.equal((reports[0] as { data: { role: string } }).data.role, 'pm');
  assert.equal(parseEvent(reports[0]).ok, true);
});

test('a limit, a missing provider and a run that gave nothing are reported as for a start job', async (t) => {
  const limited = setup(t, scripted({ state: 'limit', limit: { window: 'week', resetsAt: 99, tech: 'weekly limit' } }));
  assert.deepEqual(await runJob(limited.env, limited.payload), { outcome: 'limit', limit: { window: 'week', resets_at: 99, tech: 'weekly limit' }, detail: 'weekly limit' });
  limited.assertThrownAway();

  const none = setup(t);
  none.env.adapters = registryOf([]);
  const missing = await runJob(none.env, none.payload);
  assert.equal(missing.outcome, 'env_failed');
  assert.deepEqual(missing, await runJob(none.env, { ...none.payload, role_name: 'start', talk: { idea: 'x', answered: [] } } as never));
  assert.equal(none.runs.length, 0);

  const stopped = setup(t, scripted({ state: 'aborted' }));
  assert.deepEqual(await runJob(stopped.env, stopped.payload), { outcome: 'env_failed', detail: 'The run was stopped before the screen designer answered.' });

  const silent = setup(t, { ...fakeAdapter, run: async (r) => ({ ...await fakeAdapter.run(r), structured: undefined }) });
  assert.deepEqual(await runJob(silent.env, silent.payload), { outcome: 'error', detail: 'The screen designer did not answer with the data that was asked for.' });

  const broken = setup(t, { ...fakeAdapter, run: () => Promise.reject(new Error('adapter broke')) });
  await assert.rejects(runJob(broken.env, broken.payload), /adapter broke/);
  broken.assertThrownAway();
});
