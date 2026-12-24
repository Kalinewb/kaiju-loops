// On a machine without a sandbox a task's checks are refused. No AI is involved, so the refusal speaks of the tests, and
// the machine's status says that nothing is tested there. A refused build keeps its own wordings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecks } from '../runner/checks.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { installPackages } from '../runner/install.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { checkSandbox } from '../runner/run-sandbox.ts';
import { createSandboxSpawner, sandboxStatus } from '../runner/sandbox.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const MISSING = { platform: 'linux', available: () => false } as const;
const TECH = 'refusing to run checks unsandboxed: bubblewrap (bwrap) is not available';
const PLAIN = 'The tests were not run, because this machine cannot keep them inside the project folder. Ask whoever looks after the machine to set that up.';

test('a refused check carries its own two wordings, could not run, and the try is not counted', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'vibmngr-refused-words-'));
  const remote = makeRemote();
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const home = new RunnerHome(join(base, 'runner'));
  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const wt = await createWorktree(home, project, 'N-1', 1);

  await assert.rejects(checkSandbox({ home, sandbox: MISSING })(wt.dir), { name: 'SandboxError', code: 'sandbox_missing', tech: TECH, plain: PLAIN });

  const checks = [{ cmd: 'true', expect: 'exit0' }];
  const outcome = await runChecks(checks, { cwd: wt.dir, sandbox: checkSandbox({ home, sandbox: MISSING }), timeoutS: 30 });
  assert.deepEqual(outcome, { result: { outcome: 'could_not_run', detail: `${PLAIN} (${TECH})`, cause: 'no_sandbox' }, runs: [] });

  const result = await runChecksJob(
    { home, sandbox: MISSING, adapters: {} as never, defaultAdapter: null, secrets: {}, emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now },
    {
      kind: 'checks', project, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' },
      task: { id: 'N-1', title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false },
      base_sha: remote.seed, head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), timeout_s: 30,
      ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
    },
  );
  assert.deepEqual(result, { outcome: 'could_not_run', detail: `${PLAIN} (${TECH})`, cause: 'no_sandbox' });

  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock()); const m = joinMachine(s.db); seedProject(s.db, m.machine_id);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, done: JobResult) => finishWork(ctx, m.machine_id, job.id, { result: done });
  finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] });
  finish(claim(), result);
  assert.equal(one<{ counted: number }>(s.db, 'SELECT counted FROM attempts').counted, 0);
  assert.equal(one<{ attempts_count: number }>(s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count, 0);
});

test('with an install command, the refused install speaks of the tests before tests and of the AI before a build', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'vibmngr-refused-install-'));
  const remote = makeRemote();
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  // With a package file on the main line, a refused install stops the job.
  const seed = pushCommit(remote.remote, { 'package.json': '{}\n' }, 'Add packages');
  const home = new RunnerHome(join(base, 'runner'));
  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const wt = await createWorktree(home, project, 'N-1', 1);
  const install = { cmd: 'true', timeout_s: 30 };
  const env = { home, sandbox: MISSING, adapters: {} as never, defaultAdapter: null, secrets: {}, emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now };

  const tested = await runChecksJob(env, {
    kind: 'checks', project, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [{ cmd: 'true', expect: 'exit0' }], files: [], allow_test_edits: false },
    base_sha: seed, head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), timeout_s: 30, install,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  assert.equal(tested.outcome, 'could_not_run');
  assert.ok(tested.detail!.includes(PLAIN) && tested.detail!.includes(TECH), tested.detail);
  assert.doesNotMatch(tested.detail!, /The AI was not started/);

  const other = await createWorktree(home, project, 'N-2', 1);
  const refused = await installPackages({ ...env, building: true }, other.dir, 'main', install);
  assert.match(refused!, /The AI was not started, because this machine cannot keep it inside the project folder/);
  assert.doesNotMatch(refused!, /The tests were not run/);
});

test('a refused build keeps the wordings about the AI', () => {
  assert.throws(() => createSandboxSpawner({ mode: 'write', writable: ['/srv/work/a'], tools: ['edit', 'shell'], network: false }, MISSING), {
    name: 'SandboxError',
    code: 'sandbox_missing',
    tech: 'refusing to run a write job unsandboxed: bubblewrap (bwrap) is not available',
    plain: 'The AI was not started, because this machine cannot keep it inside the project folder. Ask whoever looks after the machine to set that up.',
  });
});

test('the status of a machine whose sandbox is off names the tests too', () => {
  const status = sandboxStatus(MISSING);
  assert.match(status.tech, /: builds, checks and reading runs that start a process are refused;/);
  assert.match(status.plain, /so nothing is built or tested here,/);
});
