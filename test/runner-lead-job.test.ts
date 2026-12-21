// The lead's job on a machine: a 'lead' role payload has no task, the fake provider answers the lead's schema, and the model run is kept as the lead's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { parseEvent } from '../shared/runner-api.ts';
import type { LeadPayload, RunnerEvent } from '../shared/runner-api.ts';
import { LEAD_SCHEMA } from '../server/engine/roles/lead.ts';
import { makeRemote, tempDir } from './helpers/git.ts';

function roleRun(script?: unknown): RoleRun {
  const ctl = new AbortController();
  return {
    runId: crypto.randomUUID(), cwd: tempDir('vibmngr-lead-cwd-'), system: 'lead', prompt: 'Order the tasks.', model: 'fake-standard', effort: 'medium',
    access: { mode: 'read', writable: [], tools: ['read'], network: false }, output: { schema: LEAD_SCHEMA }, budget: { maxSeconds: 30 },
    env: script === undefined ? {} : { VIBMNGR_FAKE_SCRIPT: JSON.stringify(script) }, signal: ctl.signal, log: () => {}, spawn: (() => { throw new Error('no process expected'); }) as never,
  } as unknown as RoleRun;
}

test('the fake provider answers the lead\'s schema with no updates, a scripted answer unchanged, and honours a limit', async () => {
  const none = await fakeAdapter.run(roleRun());
  assert.equal(none.state, 'ok'); assert.deepEqual(none.structured, { updates: [] });

  const answer = { updates: [{ id: 'N-1', why: 'First.', priority: 'high', priority_reason: 'Blocks others.', model_tier: null, effort: null, allow_test_edits: null, deps: ['N-2'] }] };
  for (const script of [{ lead: answer }, { build: {}, review: {}, lead: answer }]) {
    const res = await fakeAdapter.run(roleRun(script));
    assert.deepEqual(res.structured, answer);
  }
  const own = await fakeAdapter.run(roleRun({ build: {}, lead: { text: 'x', lead: answer } }));
  assert.deepEqual(own.structured, answer);

  for (const script of [{ state: 'limit', limit: { window: 'week', resetsAt: 99 } }, { build: {}, lead: { state: 'limit', limit: { window: 'week', resetsAt: 99 } } }]) {
    const res = await fakeAdapter.run(roleRun(script));
    assert.equal(res.state, 'limit'); assert.equal(res.limit?.resetsAt, 99);
  }
});

function setup(t: { after(fn: () => void): void }, adapter: ProviderAdapter = fakeAdapter) {
  const remote = makeRemote(); const root = tempDir('vibmngr-lead-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const events: RunnerEvent[] = [];
  const systems: string[] = [];
  const spy: ProviderAdapter = { ...adapter, run: (r) => { systems.push(r.system); return adapter.run(r); } };
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: (e) => { events.push(e); }, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const payload: LeadPayload = {
    kind: 'role', role_name: 'lead', person_id: null,
    project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' },
    prompt: 'Order the tasks.', schema: LEAD_SCHEMA, role: { provider_kind: 'fake', model: 'fake-standard', tier: 'standard', effort: 'medium' } as LeadPayload['role'],
    max_seconds: 30, max_usd: null,
  };
  return { env, events, systems, payload };
}

test('a lead job answers, reports one model run as the lead\'s, and the system text is the lead\'s', async (t) => {
  const s = setup(t);
  const res = await runJob(s.env, s.payload);
  assert.deepEqual(res, { outcome: 'ok', answer: { updates: [] } });
  const runs = s.events.filter((e) => e.kind === 'model_run');
  assert.equal(runs.length, 1);
  assert.equal((runs[0] as { data: { role: string } }).data.role, 'lead');
  assert.equal(s.systems.length, 1);
  assert.match(s.systems[0]!, /lead/i); assert.doesNotMatch(s.systems[0]!, /product manager/i);
});

test('a lead job whose provider answers a limit ends as a limit', async (t) => {
  const limited: ProviderAdapter = { ...fakeAdapter, run: (r) => fakeAdapter.run({ ...r, env: { ...r.env, VIBMNGR_FAKE_SCRIPT: JSON.stringify({ state: 'limit', limit: { window: 'five_hour', resetsAt: 5 } }) } }) };
  const s = setup(t, limited);
  const res = await runJob(s.env, s.payload);
  assert.equal(res.outcome, 'limit');
});

test('the boundary accepts a model run of the lead and still refuses an unknown role', () => {
  const data = { role: 'lead', provider_kind: 'fake', model_id: 'm', effort: 'low', started_at: 1, ended_at: 2, cost_usd: 0, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' };
  assert.equal(parseEvent({ id: crypto.randomUUID(), kind: 'model_run', data }).ok, true);
  assert.equal(parseEvent({ id: crypto.randomUUID(), kind: 'model_run', data: { ...data, role: 'janitor' } }).ok, false);
});
