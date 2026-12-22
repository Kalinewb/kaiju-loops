// The goals job on a machine: a 'goals' role payload has no task, the runner does it read only on a checkout that is gone
// afterwards, and the fake provider answers the goals schema.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { GoalsPayload, RunnerEvent } from '../shared/runner-api.ts';
import { GOALS_SCHEMA } from '../server/engine/roles/goals.ts';
import { LEAD_SCHEMA } from '../server/engine/roles/lead.ts';
import { PM_SCHEMA } from '../server/engine/roles/pm.ts';
import { SPLIT_SCHEMA } from '../server/engine/roles/split.ts';
import { START_SCHEMA } from '../server/engine/roles/start.ts';
import { makeRemote, remoteMain, tempDir } from './helpers/git.ts';

function roleRun(schema: object, script?: unknown): RoleRun {
  const ctl = new AbortController();
  return {
    runId: crypto.randomUUID(), cwd: tempDir('vibmngr-goals-cwd-'), system: 'product manager', prompt: 'Plan.', model: 'fake-standard', effort: 'medium',
    access: { mode: 'read', writable: [], tools: ['read'], network: false }, output: { schema }, budget: { maxSeconds: 30 },
    env: script === undefined ? {} : { VIBMNGR_FAKE_SCRIPT: JSON.stringify(script) }, signal: ctl.signal, log: () => {}, spawn: (() => { throw new Error('no process expected'); }) as never,
  } as unknown as RoleRun;
}

const ANSWER = { new_tasks: [{ title: 'Show a battery icon', description: 'So the level is seen at once.', goal: 'g1' }] };

test('the fake provider answers the goals schema with no new tasks, a scripted answer in both forms, and honours a limit', async () => {
  const none = await fakeAdapter.run(roleRun(GOALS_SCHEMA));
  assert.equal(none.state, 'ok'); assert.deepEqual(none.structured, { new_tasks: [] });

  for (const script of [{ goals: ANSWER }, { build: {}, review: {}, goals: ANSWER }, { build: {}, goals: { text: 'x', goals: ANSWER } }]) {
    const res = await fakeAdapter.run(roleRun(GOALS_SCHEMA, script));
    assert.deepEqual(res.structured, ANSWER, JSON.stringify(script));
  }
  const limited = await fakeAdapter.run(roleRun(GOALS_SCHEMA, { build: {}, goals: { state: 'limit', limit: { window: 'week', resetsAt: 99 } } }));
  assert.equal(limited.state, 'limit'); assert.equal(limited.limit?.resetsAt, 99);
});

test('a triage, a split, a lead and a start run still get their own answers beside a scripted goals', async () => {
  const own = { triage: { decision: 'never' }, split: { can_split: false }, lead: { updates: ['mine'] }, start: { questions: ['Who is it for?'], summary: null } };
  for (const script of [{ ...own, goals: ANSWER }, { build: {}, ...own, goals: ANSWER }]) {
    for (const [schema, want] of [[PM_SCHEMA, own.triage], [SPLIT_SCHEMA, own.split], [LEAD_SCHEMA, own.lead], [START_SCHEMA, own.start], [GOALS_SCHEMA, ANSWER]] as const) {
      const res = await fakeAdapter.run(roleRun(schema, script));
      assert.deepEqual(res.structured, want);
    }
  }
});

test('a goals job runs read only as the product manager on a checkout of the main line that is gone afterwards', async (t) => {
  const remote = makeRemote(); const root = tempDir('vibmngr-goals-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const events: RunnerEvent[] = [];
  const runs: { run: RoleRun; hadMainLine: boolean }[] = [];
  const spy: ProviderAdapter = { ...fakeAdapter, run: (r) => { runs.push({ run: r, hadMainLine: existsSync(join(r.cwd, 'README.md')) }); return fakeAdapter.run(r); } };
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: (e) => { events.push(e); }, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const payload: GoalsPayload = {
    kind: 'role', role_name: 'goals', person_id: null,
    project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' },
    prompt: 'Plan.', schema: GOALS_SCHEMA, role: { provider_kind: 'fake', model: 'fake-standard', tier: 'standard', effort: 'medium' },
    max_seconds: 30, max_usd: null, goals: [{ id: 'g1', title: 'Make the battery easy to read' }],
  };
  const head = remoteMain(remote.remote);
  assert.deepEqual(await runJob(env, payload), { outcome: 'ok', answer: { new_tasks: [] } });
  assert.equal(runs.length, 1);
  const { run, hadMainLine } = runs[0]!;
  assert.equal(hadMainLine, true);
  assert.deepEqual(run.access, { mode: 'read', writable: [], tools: ['read'], network: false });
  assert.match(run.system, /product manager/i);
  assert.equal(existsSync(run.cwd), false, 'the checkout is removed');
  assert.equal(remoteMain(remote.remote), head);
  const models = events.filter((e) => e.kind === 'model_run');
  assert.equal(models.length, 1);
  assert.equal((models[0] as { data: { role: string } }).data.role, 'pm');
});
