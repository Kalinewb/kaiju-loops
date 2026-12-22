// A run writes one line to its job log that says whether its sandbox was on, taken from the check that chose the
// run's Spawner. The sandbox is a stand-in for bwrap that runs the command as it is, and the availability check is injected.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runBuild, runReview, runRoleJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';
import type { BuildPayload, LeadPayload, ReviewPayload, RolePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit } from './helpers/git.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-in is a script run as a program' };
const SECRET = 'sk-test-planted-secret-4417';
const project = (repo: string) => ({ id: 'p1', key: 'N', name: 'Project', repo_url: repo, main_branch: 'main' });
const task = { id: 'N-1', title: 'Add files', body: 'Add them.', hint: null, checks: [], files: [], allow_test_edits: false };
const role = { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' } as const;

function world(t: TestContext, sandbox: (bwrap: string, home: string) => SandboxOptions) {
  const remote = makeRemote();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-sandbox-log-')));
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const bwrap = join(root, 'bwrap');
  writeFileSync(bwrap, `#!${process.execPath}
const all = process.argv.slice(2), command = all.slice(all.indexOf('--') + 1);
const run = require('node:child_process').spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
process.exit(run.status ?? 1);
`);
  chmodSync(bwrap, 0o755);
  const home = join(root, 'owner-home');
  const lines: string[] = [];
  const events: string[] = [];
  const spy: ProviderAdapter = { ...fakeAdapter, run: (r) => { events.push('provider'); return fakeAdapter.run(r); } };
  const env: JobEnv = {
    home: new RunnerHome(join(root, 'runner')), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: { ANTHROPIC_API_KEY: SECRET },
    emit: () => {}, log: (text) => { lines.push(text); events.push(`log:${text}`); }, signal: new AbortController().signal, now: Date.now,
    sandbox: sandbox(bwrap, home),
  };
  const build = (): BuildPayload => ({
    kind: 'build', project: project(remote.remote), attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1/1' }, task, role, last_failure: null, max_seconds: 30, max_usd: null,
  });
  const review = (head: string): ReviewPayload => ({
    kind: 'review', project: project(remote.remote), attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1/1' }, task, role, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null,
  });
  const readRole = (name: 'pm' | 'split'): RolePayload => ({
    kind: 'role', role_name: name, person_id: null, project: project(remote.remote), task: { id: 'N-1', title: 'Add files' },
    prompt: 'Look at the task.', schema: { type: 'object' }, role, max_seconds: 30, max_usd: null,
  });
  const lead = (): LeadPayload => ({
    kind: 'role', role_name: 'lead', person_id: null, project: project(remote.remote), prompt: 'Order the tasks.', schema: { type: 'object' }, role, max_seconds: 30, max_usd: null,
  });
  const marks = () => lines.filter((l) => /sandbox_o(n|ff)/.test(l));
  return { remote, root, home, env, lines, events, build, review, readRole, lead, marks };
}

const on = (bwrap: string, home: string): SandboxOptions => ({ platform: 'linux', available: () => true, bwrap, home });
const off = (bwrap: string, home: string): SandboxOptions => ({ platform: 'linux', available: () => false, bwrap, home });

for (const kind of ['build', 'review'] as const) {
  test(`a ${kind} with a working sandbox logs one sandbox_on line before the provider starts`, scripted, async (t) => {
    const w = world(t, on);
    if (kind === 'build') assert.equal((await runBuild(w.env, w.build())).outcome, 'ok');
    else assert.equal((await runReview(w.env, w.review(pushCommit(w.remote.remote, { 'a.txt': 'a\n' }, 'A')))).outcome, 'ok');
    assert.equal(w.marks().length, 1, w.lines.join(''));
    assert.match(w.marks()[0]!, new RegExp(`^${kind}: sandbox_on: bubblewrap sandbox`));
    const logged = w.events.findIndex((e) => /^log:.*sandbox_on/.test(e));
    assert.ok(logged >= 0 && logged < w.events.indexOf('provider'), 'the line comes before the provider starts');
    const line = w.marks()[0]!;
    assert.ok(!line.includes(w.home) && !line.includes(w.root) && !line.includes(SECRET) && !line.includes('fake'), line);
  });
}

test('where the check reports no sandbox on a platform that allows it, the line says sandbox_off', scripted, async (t) => {
  const w = world(t, (bwrap, home) => ({ ...off(bwrap, home), allowUnsandboxed: true }));
  assert.equal((await runBuild(w.env, w.build())).outcome, 'ok');
  assert.equal(w.marks().length, 1);
  assert.match(w.marks()[0]!, /^build: sandbox_off: no sandbox \(/);
  assert.ok(!w.marks()[0]!.includes(w.home) && !w.marks()[0]!.includes(SECRET));
});

test('a refused write run logs its refusal and no sandbox_on line', scripted, async (t) => {
  const w = world(t, off);
  const res = await runBuild(w.env, w.build());
  assert.equal(res.outcome, 'env_failed');
  assert.ok(w.lines.some((l) => /refusing to run a write job unsandboxed/.test(l)));
  assert.ok(!w.lines.some((l) => /sandbox_on/.test(l)));
  assert.ok(!w.events.includes('provider'));
});

const readingRuns = [
  { name: 'a triage', prefix: 'pm', payload: (w: ReturnType<typeof world>) => w.readRole('pm') },
  { name: 'a split', prefix: 'pm', payload: (w: ReturnType<typeof world>) => w.readRole('split') },
  { name: 'a lead', prefix: 'lead', payload: (w: ReturnType<typeof world>) => w.lead() },
] as const;

for (const r of readingRuns) {
  test(`${r.name} job with a working sandbox logs one ${r.prefix}: sandbox_on line before the provider starts`, scripted, async (t) => {
    const w = world(t, on);
    const res = await runRoleJob(w.env, r.payload(w));
    assert.notEqual(res.outcome, 'env_failed', w.lines.join(''));
    assert.ok(w.events.includes('provider'), 'the provider ran');
    assert.equal(w.marks().length, 1, w.lines.join(''));
    assert.match(w.marks()[0]!, new RegExp(`^${r.prefix}: sandbox_on: bubblewrap sandbox`));
    if (r.prefix === 'lead') assert.match(w.marks()[0]!, /^lead: sandbox_on: bubblewrap sandbox/);
    const logged = w.events.findIndex((e) => /^log:.*sandbox_on/.test(e));
    assert.ok(logged >= 0 && logged < w.events.indexOf('provider'), 'the line comes before the provider starts');
    const line = w.marks()[0]!;
    assert.ok(!line.includes(w.home) && !line.includes(w.root) && !line.includes(w.remote.remote) && !line.includes(SECRET) && !line.includes('fake'), line);
  });

  test(`${r.name} job with no sandbox where that is allowed logs a ${r.prefix}: sandbox_off line`, scripted, async (t) => {
    const w = world(t, (bwrap, home) => ({ ...off(bwrap, home), allowUnsandboxed: true }));
    const res = await runRoleJob(w.env, r.payload(w));
    assert.notEqual(res.outcome, 'env_failed', w.lines.join(''));
    assert.equal(w.marks().length, 1, w.lines.join(''));
    assert.match(w.marks()[0]!, /^(pm|lead): sandbox_off: no sandbox \(/);
    assert.match(w.marks()[0]!, new RegExp(`^${r.prefix}: `));
    const line = w.marks()[0]!;
    assert.ok(!line.includes(w.home) && !line.includes(w.root) && !line.includes(w.remote.remote) && !line.includes(SECRET), line);
  });
}
