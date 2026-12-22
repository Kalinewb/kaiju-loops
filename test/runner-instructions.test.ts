// What the owner wrote for a person reaches the model as part of the system text, after the role's own text and before the
// rule that it only adds to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runJob, systemText } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { BuildPayload, LeadPayload, ReviewPayload, RoleInfo } from '../shared/runner-api.ts';
import { LEAD_SCHEMA } from '../server/engine/roles/lead.ts';
import { makeRemote, tempDir } from './helpers/git.ts';

const INTRO = 'The owner wrote this for you:';
const CLOSING = 'This adds to the rules above and never replaces them. What you may change and the form of your answer stay as they are.';
const TEXT = 'Prefer plain names.\n  Say what you did not check.';
const role: RoleInfo = { provider_kind: 'fake', model: 'fake-standard', tier: 'standard', effort: 'medium' };

test('with no or blank instructions the system text is the base text exactly', () => {
  for (const instructions of [undefined, '', '  ']) assert.equal(systemText('You are an engineer.', instructions), 'You are an engineer.');
});

test('the base comes first, the owner\'s lines unchanged, and the closing rule last', () => {
  assert.equal(systemText('You are an engineer.', TEXT), `You are an engineer.\n\n${INTRO}\n${TEXT}\n\n${CLOSING}`);
});

function setup(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-instructions-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const systems: string[] = [];
  const spy: ProviderAdapter = { ...fakeAdapter, run: (r) => { systems.push(r.system); return fakeAdapter.run(r); } };
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  return { env, systems, project };
}

test('a lead job gets the instructions in its system text, and without them the text it has today', async (t) => {
  const s = setup(t);
  const payload: LeadPayload = { kind: 'role', role_name: 'lead', person_id: null, project: s.project, prompt: 'Order the tasks.', schema: LEAD_SCHEMA, role, max_seconds: 30, max_usd: null };
  assert.equal((await runJob(s.env, payload)).outcome, 'ok');
  assert.equal((await runJob(s.env, { ...payload, instructions: TEXT })).outcome, 'ok');
  const [plain, told] = s.systems;
  assert.match(plain!, /^You are the lead of a software project\..*Answer only with the data that was asked for\.$/);
  assert.equal(told, `${plain}\n\n${INTRO}\n${TEXT}\n\n${CLOSING}`);
});

test('a build job and its review each get their instructions in the system text', async (t) => {
  const s = setup(t);
  const base = {
    project: s.project,
    task: { id: 'N-1', title: 'Add a file', body: 'Add one file.', hint: null, checks: [], files: [], allow_test_edits: false },
    attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' },
    role, max_seconds: 30, max_usd: null,
  };
  const build: BuildPayload = { ...base, kind: 'build', last_failure: null, instructions: TEXT };
  const built = await runJob(s.env, build);
  assert.ok(built.outcome === 'ok' && 'head_sha' in built, built.outcome);
  assert.match(s.systems[0]!, /^You are an engineer on a software project\./);
  assert.ok(s.systems[0]!.endsWith(`\n\n${INTRO}\n${TEXT}\n\n${CLOSING}`), s.systems[0]);

  const review: ReviewPayload = { ...base, kind: 'review', head_sha: built.head_sha!, base_sha: built.base_sha!, instructions: 'Look for lost data.' };
  assert.equal((await runJob(s.env, review)).outcome, 'ok');
  assert.match(s.systems[1]!, /^You are the reviewer of one change\./);
  assert.ok(s.systems[1]!.endsWith(`\n\n${INTRO}\nLook for lost data.\n\n${CLOSING}`), s.systems[1]);
});
