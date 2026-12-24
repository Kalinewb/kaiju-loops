// A test command the system stopped (exit 137 or 143) says nothing about the change: it could not run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { runBatchJob } from '../runner/batch.ts';
import { runChecks } from '../runner/checks.ts';
import type { CheckSandbox, RunChecksOptions } from '../runner/checks.ts';
import { RunnerHome } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { CheckSpec } from '../shared/runner-api.ts';
import { unsandboxed } from './helpers/checks.ts';
import { clock, joinMachine, one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

/** A fresh folder for one test, removed after it. */
function folder(t: test.TestContext) {
  const dir = tempDir('vibmngr-stopped-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
const run = (cwd: string, checks: CheckSpec[], extra: Partial<RunChecksOptions> = {}) => runChecks(checks, { cwd, sandbox: unsandboxed, timeoutS: 20, rerun: true, ...extra });
/** How often a command that starts with `echo x >> runs` ran. */
const runsOf = (dir: string) => readFileSync(join(dir, 'runs'), 'utf8').split('\n').filter(Boolean).length;
const OUT_OF_MEMORY = (cmd: string) => `"${cmd}" was stopped by the system (exit 137); the computer may have run out of memory.`;
const ASKED_TO_STOP = (cmd: string) => `"${cmd}" was asked to stop by the system (exit 143), as happens when the computer shuts down.`;

/** Runs the command and then ends with `code` itself, as the sandbox program does when what it runs is stopped. */
const endsWith = (code: number): CheckSandbox => async (cwd) => {
  const inner = await unsandboxed(cwd);
  return { spawn: (command, args, options) => inner.spawn('sh', ['-c', `"$@"; exit ${code}`, 'sh', command, ...args], options) };
};

for (const [signal, code, detail] of [['9', 137, OUT_OF_MEMORY], ['15', 143, ASKED_TO_STOP]] as const) {
  test(`a test program stopped inside the shell with signal ${signal} could not run, and runs once`, async (t) => {
    const dir = folder(t); const cache = folder(t);
    // A committed, clean tree, so a pass could be kept. The file that counts the runs is ignored.
    git(dir, 'init', '-q'); writeFileSync(join(dir, '.gitignore'), 'runs\n');
    git(dir, 'add', '.gitignore'); git(dir, 'commit', '-qm', 'first');
    const kept = { cacheDir: cache, treeSha: git(dir, 'rev-parse', 'HEAD^{tree}') };
    const cmd = `echo x >> runs; sh -c 'kill -${signal} $$'; exit $?`;
    const r = await run(dir, [{ cmd, expect: 'exit0' }], kept);
    assert.deepEqual(r.result, { outcome: 'could_not_run', detail: detail(cmd), cause: code === 137 ? 'memory' : 'shutdown' });
    assert.equal(r.runs[0].report.exit, code); assert.equal(r.runs[0].report.ok, false);
    assert.equal(runsOf(dir), 1);
    assert.deepEqual(readdirSync(cache), []);
    // The control: in the same setup a command that passes does leave an entry.
    assert.deepEqual((await run(dir, [{ cmd: 'true', expect: 'exit0' }], kept)).result, { outcome: 'passed' });
    assert.equal(readdirSync(cache).length, 1);
  });

  test(`a sandbox program that ends with ${code} itself could not run`, async (t) => {
    const dir = folder(t);
    const cmd = 'echo x >> runs';
    const r = await run(dir, [{ cmd, expect: 'exit0' }], { sandbox: endsWith(code) });
    assert.deepEqual(r.result, { outcome: 'could_not_run', detail: detail(cmd), cause: code === 137 ? 'memory' : 'shutdown' });
    assert.equal(r.runs[0].report.exit, code);
    assert.equal(runsOf(dir), 1);
  });
}

test('a crash, a time-out number and an ordinary failure stay failures, after the usual repeats', async (t) => {
  for (const code of [134, 139, 124, 1]) {
    const dir = folder(t);
    const r = await run(dir, [{ cmd: `echo x >> runs; exit ${code}`, expect: 'exit0' }]);
    assert.equal(r.result.outcome, 'failed', String(code));
    assert.equal(r.result.failed?.exit, code);
    assert.equal(runsOf(dir), 3);
  }
});

test('contains: that was met passes with exit 137, and one that was not met could not run', async (t) => {
  const dir = folder(t);
  assert.deepEqual((await run(dir, [{ cmd: 'echo all good; exit 137', expect: 'contains:all good' }])).result, { outcome: 'passed' });
  const no = await run(dir, [{ cmd: 'echo half; exit 137', expect: 'contains:all good' }]);
  assert.equal(no.result.outcome, 'could_not_run');
});

test('a command that moved the commit and was then stopped is a failure', async (t) => {
  const dir = folder(t);
  git(dir, 'init', '-q'); git(dir, 'commit', '--allow-empty', '-qm', 'first');
  const head = git(dir, 'rev-parse', 'HEAD');
  const r = await run(dir, [{ cmd: 'git -c user.name=t -c user.email=t@example.com commit --allow-empty -qm second; exit 137', expect: 'exit0' }], { expectedCommit: head });
  assert.equal(r.result.outcome, 'failed');
  assert.match(r.result.failed!.output_tail, /moved the commit/);
});

test('a batch whose command was stopped is not run, never red', async (t) => {
  const remote = makeRemote(); const root = folder(t); t.after(() => remote.close());
  const env: JobEnv = { home: new RunnerHome(root), adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } };
  const res = await runBatchJob(env, { kind: 'batch', batch_id: 'b1', project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' }, sha: remote.seed, checks: [{ cmd: 'exit 137', expect: 'exit0' }], timeout_s: 20 });
  assert.equal(res.outcome, 'not_run');
  assert.equal(res.failures, undefined);
  assert.equal(res.detail, OUT_OF_MEMORY('exit 137'));
  assert.ok(!existsSync(join(root, 'worktrees', 'N')) || readdirSync(join(root, 'worktrees', 'N')).length === 0);
});

test('a tests job whose command was stopped does not count against the task', async (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = s.app.engine; ctx.now = () => c.now;
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { files: ['one'] });
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const stopped = await run(folder(t), [{ cmd: 'exit 137', expect: 'exit0' }]);
  finishWork(ctx, m.machine_id, claim().id, { result: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] } });
  const checks = claim();
  assert.equal(checks.payload.kind, 'checks');
  finishWork(ctx, m.machine_id, checks.id, { result: stopped.result });
  assert.deepEqual({ ...one<{ stage: string; attempts_count: number }>(s.db, "SELECT stage, attempts_count FROM tasks WHERE id='N-1'") }, { stage: 'tests', attempts_count: 0 });
  assert.equal(one<{ state: string }>(s.db, "SELECT state FROM jobs WHERE kind='checks' ORDER BY rowid DESC LIMIT 1").state, 'queued', 'the tests run again');
});
