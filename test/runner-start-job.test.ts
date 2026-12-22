// The question agent's job on a machine: a 'start' role payload has no repository, so it runs in an empty folder of the runner's own that is gone afterwards, and its model run is kept as the product manager's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { parseEvent } from '../shared/runner-api.ts';
import type { RunnerEvent, StartPayload } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

const SCHEMA = { type: 'object', additionalProperties: false, required: ['questions', 'summary'], properties: { questions: { type: 'array' }, summary: {} } };
const NOTHING = { questions: [], summary: null };
const SCRIPTED = { questions: [{ question: 'Who is it for?' }], summary: null };

/** An adapter that answers like the fake one with this script. */
const scripted = (script: unknown): ProviderAdapter => ({ ...fakeAdapter, run: (r) => fakeAdapter.run({ ...r, env: { ...r.env, VIBMNGR_FAKE_SCRIPT: JSON.stringify(script) } }) });

function setup(t: { after(fn: () => void): void }, adapter: ProviderAdapter = fakeAdapter, repo_url: string | null = '') {
  const root = tempDir('vibmngr-start-home-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events: RunnerEvent[] = [];
  const logs: string[] = [];
  const runs: { run: RoleRun; entries: string[]; real: string }[] = [];
  const spy: ProviderAdapter = {
    ...adapter,
    run: (r) => { runs.push({ run: r, entries: readdirSync(r.cwd), real: realpathSync(r.cwd) }); return adapter.run(r); },
  };
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: (e) => { events.push(e); }, log: (l) => { logs.push(l); },
    signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const payload: StartPayload = {
    kind: 'role', role_name: 'start', person_id: null, provider_id: 'pr1',
    project: { id: 'p1', key: 'N', name: 'Idea', repo_url, main_branch: 'main' },
    prompt: 'Ask about the idea.', schema: SCHEMA, role: { provider_kind: 'fake', model: 'fake-standard', tier: 'standard', effort: 'medium' },
    max_seconds: 30, max_usd: null, talk: { idea: 'A list of chores.', answered: [] },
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
  return { env, root, events, logs, runs, payload, assertThrownAway };
}

for (const [name, url] of [['empty', ''], ['missing', '/no/such/repository.git'], ['not set', null]] as const) {
  test(`a start job whose repository address is ${name} answers, and nothing is cloned`, async (t) => {
    const s = setup(t, fakeAdapter, url);
    assert.deepEqual(await runJob(s.env, s.payload), { outcome: 'ok', answer: NOTHING });
    s.assertThrownAway();
    assert.equal(existsSync(join(s.root, 'repos')), false);
    assert.equal(existsSync(join(s.root, 'worktrees')), false);
  });
}

test('the folder is removed with whatever was put in it or beside it, also when the run ends in an error', async (t) => {
  const messy: ProviderAdapter = {
    ...fakeAdapter,
    run: (r) => { writeFileSync(join(r.cwd, 'left.txt'), 'x'); writeFileSync(join(dirname(r.cwd), 'settings.json'), '{}'); return scripted({ state: 'error', text: 'it broke' }).run(r); },
  };
  const s = setup(t, messy);
  const res = await runJob(s.env, s.payload);
  assert.equal(res.outcome, 'error');
  assert.match((res as { detail: string }).detail, /question agent.*it broke/);
  s.assertThrownAway();
});

test('the folder is removed when the adapter throws', async (t) => {
  const s = setup(t, { ...fakeAdapter, run: () => Promise.reject(new Error('adapter broke')) });
  await assert.rejects(runJob(s.env, s.payload), /adapter broke/);
  s.assertThrownAway();
});

test('the run reads only, writes nowhere, has no network, and is told to ask questions', async (t) => {
  const s = setup(t);
  await runJob(s.env, s.payload);
  const { run } = s.runs[0]!;
  assert.equal(run.access.mode, 'read');
  assert.deepEqual(run.access.writable, []);
  assert.equal(run.access.network, false);
  assert.match(run.system, /questions/);
  assert.match(run.system, /Never write code/);
  assert.doesNotMatch(run.system, /product manager|main line/);
});

test('the model run is kept as the product manager\'s and passes the boundary', async (t) => {
  const s = setup(t);
  await runJob(s.env, s.payload);
  const reports = s.events.filter((e) => e.kind === 'model_run');
  assert.equal(reports.length, 1);
  assert.equal((reports[0] as { data: { role: string } }).data.role, 'pm');
  assert.equal(parseEvent(reports[0]).ok, true);
});

test('a limit, an unsafe machine, a stop and a missing answer are reported as they are for the lead', async (t) => {
  const limited = setup(t, scripted({ state: 'limit', limit: { window: 'week', resetsAt: 99, tech: 'weekly limit' } }));
  assert.deepEqual(await runJob(limited.env, limited.payload), { outcome: 'limit', limit: { window: 'week', resets_at: 99, tech: 'weekly limit' }, detail: 'weekly limit' });
  limited.assertThrownAway();

  const unsafe = setup(t, scripted({ state: 'env_failed', text: 'no tools here' }));
  assert.deepEqual(await runJob(unsafe.env, unsafe.payload), { outcome: 'env_failed', detail: 'no tools here' });

  const stopped = setup(t, scripted({ state: 'aborted' }));
  assert.deepEqual(await runJob(stopped.env, stopped.payload), { outcome: 'env_failed', detail: 'The run was stopped before the question agent answered.' });

  const silent = setup(t, { ...fakeAdapter, run: async (r) => ({ ...await fakeAdapter.run(r), structured: undefined }) });
  assert.deepEqual(await runJob(silent.env, silent.payload), { outcome: 'error', detail: 'The question agent did not answer with the data that was asked for.' });
});

test('the fake provider answers a scripted start in every form of script', async (t) => {
  for (const script of [{ start: SCRIPTED }, { build: {}, review: {}, start: SCRIPTED }, { build: {}, start: { text: 'x', start: SCRIPTED } }]) {
    const s = setup(t, scripted(script));
    assert.deepEqual(await runJob(s.env, s.payload), { outcome: 'ok', answer: SCRIPTED }, JSON.stringify(script));
  }
  const other = setup(t, scripted({ build: {}, review: {} }));
  assert.deepEqual(await runJob(other.env, other.payload), { outcome: 'ok', answer: NOTHING });
});

test('with a sandbox, a start job is set up without asking git about its folder', async (t) => {
  const s = setup(t);
  s.env.sandbox = { available: () => true };
  assert.deepEqual(await runJob(s.env, s.payload), { outcome: 'ok', answer: NOTHING });
  assert.ok(s.logs.some((l) => l.startsWith('pm: sandbox_on')), s.logs.join(''));
  s.assertThrownAway();
});
