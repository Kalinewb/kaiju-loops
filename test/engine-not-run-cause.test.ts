// When the tests or the install could not run, the computer says why, and the owner reads it in plain words.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { runChecks } from '../runner/checks.ts';
import type { RunChecksOptions } from '../runner/checks.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runBuild, runChecksJob, runMerge } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { checkSandbox } from '../runner/run-sandbox.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { NOT_RUN_CAUSES, parseResult } from '../shared/runner-api.ts';
import type { BuildPayload, ChecksPayload, JobResult, MergePayload, NotRunCause } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { unsandboxed } from './helpers/checks.ts';
import { clock, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };
const SENTENCE: Record<NotRunCause, string> = {
  memory: 'The computer stopped the tests, most likely because it ran out of memory.',
  shutdown: 'The tests were cut off, as happens when the computer shuts down.',
  too_long: 'The tests took longer than this project allows, so they were stopped. The limit is under "How it is tested" on the Checks and approvals page.',
  no_start: 'The tests could not be started on the computer.',
  no_sandbox: 'The computer cannot keep the tests inside the project folder, so they were not run. Ask whoever looks after it to set that up.',
  packages: 'The project\'s packages could not be installed. Check how they are installed, under "How it is tested" on the Checks and approvals page.',
  code_not_fetched: 'The place where the code is kept did not answer, or did not let this computer in, so this computer could not get the code.',
};
const attemptText = (c: NotRunCause) => `${SENTENCE[c]} This try does not count against the task. It starts again.`;
const questionText = (c: NotRunCause) => `${SENTENCE[c]} This happened several times in a row, so the work has stopped and is not costing any more money. Fix the cause and try again, or drop the task.`;
const TODAY = {
  env_failed: 'Something on the computer went wrong, not the change itself, so this try does not count against the task. It starts again.',
  question_env_cap: 'Something on the computer went wrong several times in a row, so the work has stopped and is not costing any more money. Fix the cause and try again, or drop the task.',
};

function folder(t: TestContext) {
  const dir = tempDir('vibmngr-cause-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const causeOf = async (cwd: string, cmd: string, extra: Partial<RunChecksOptions> = {}) =>
  (await runChecks([{ cmd, expect: 'exit0' }], { cwd, sandbox: unsandboxed, timeoutS: 30, ...extra })).result;

test('the checks give each cause, from a real command or a sandbox that refuses', async (t) => {
  const dir = folder(t);
  // The sandbox looks for the folder's git files before it can refuse.
  sh(dir, 'init', '-q');
  const missing = checkSandbox({ home: new RunnerHome(folder(t)), sandbox: { platform: 'linux', available: () => false } });
  const cases: [NotRunCause, Parameters<typeof causeOf>][] = [
    ['memory', [dir, 'exit 137']],
    ['memory', [dir, 'kill -9 $$']],
    ['shutdown', [dir, 'exit 143']],
    ['too_long', [dir, 'sleep 30', { timeoutS: 1 }]],
    ['no_start', [join(dir, 'not-there'), 'true']],
    ['no_sandbox', [dir, 'true', { sandbox: missing }]],
  ];
  for (const [cause, args] of cases) {
    const r = await causeOf(...args);
    assert.deepEqual([r.outcome, r.cause], ['could_not_run', cause], `${args[1]}: ${r.detail}`);
  }
});

test('a sandbox that does not start for a command gives no_start', scripted, async (t) => {
  const base = folder(t);
  const dir = join(base, 'work'), userHome = join(base, 'home'), bwrap = join(base, 'bwrap');
  mkdirSync(dir); mkdirSync(userHome);
  sh(dir, 'init', '-q');
  // The check made before the commands passes; the command itself is never started. Only an exit code in the report
  // says that a command ran.
  writeFileSync(bwrap, `#!${process.execPath}
const { writeSync } = require('node:fs');
const all = process.argv.slice(2), at = all.indexOf('--json-status-fd'), probe = all[all.indexOf('--') + 2] === '--version';
const say = (line) => { if (at >= 0) writeSync(Number(all[at + 1]), JSON.stringify(line) + '\\n'); };
say({ 'child-pid': 2 });
if (!probe) process.exit(1);
say({ 'exit-code': 0 });
`);
  chmodSync(bwrap, 0o755);
  const sandbox = checkSandbox({ home: new RunnerHome(join(base, 'runner')), sandbox: { platform: 'linux', bwrap, home: userHome, hidden: [] } });
  const r = await causeOf(dir, 'true', { sandbox });
  assert.deepEqual([r.outcome, r.cause], ['could_not_run', 'no_start'], r.detail);
});

test('a stopped job, a check that is not understood and an empty list give no cause', async (t) => {
  const dir = folder(t);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  const options = { cwd: dir, sandbox: unsandboxed, timeoutS: 30 };
  const results = [
    await causeOf(dir, 'sleep 30', { signal: stop.signal }),
    (await runChecks([{ cmd: 'true', expect: 'sometimes' }], options)).result,
    (await runChecks([], options)).result,
  ];
  for (const r of results) {
    assert.equal(r.outcome, 'could_not_run');
    assert.equal('cause' in r, false, r.detail);
  }
});

// ---------- what the server writes ----------

const COMMAND = 'npm ci --prefix /srv/app';
const DETAIL = `"${COMMAND}" ended with exit 7. The end of its output:\ncould not reach /srv/registry`;

/** The real server with one machine and one ready task, spoken to over its routes, on a fixed clock. */
async function server(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); s.app.engine.now = () => c.now;
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db, c.now).code, name: 'Laptop', cores: 4 } }));
  assert.equal(joined.status, 201, JSON.stringify(joined.json));
  const token = joined.json.token as string;
  seedProject(s.db, joined.json.machine_id as string, { files: ['one'] });
  /** Moves past every rest, takes the next job, which must be of this kind, and reports `result` for it. */
  const run = async (kind: string, result: Record<string, unknown>) => {
    c.tick(30 * 60_000);
    const claimed = await s.withToken(token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 });
    assert.equal(claimed.json.job?.payload.kind, kind);
    const done = await s.withToken(token, 'POST', `/api/runner/jobs/${claimed.json.job.id}/finish`, { result });
    assert.equal(done.status, 200, JSON.stringify(done.json));
  };
  const notBuilt = (cause?: unknown) => run('build', { outcome: 'env_failed', files_changed: [], detail: DETAIL, ...(cause === undefined ? {} : { cause }) });
  const attempt = () => one<{ outcome: string; counted: number; fail_code: string; fail_tech: string; fail_plain: string }>(s.db, 'SELECT outcome, counted, fail_code, fail_tech, fail_plain FROM attempts ORDER BY n DESC');
  const question = () => one<{ body_code: string; body_tech: string; body_plain: string }>(s.db, 'SELECT body_code, body_tech, body_plain FROM questions');
  const count = () => one<{ attempts_count: number }>(s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count;
  return { s, run, notBuilt, attempt, question, count };
}

/** A plain text holds nothing from the computer: no command, output, path or number. */
function plainOnly(text: string) {
  assert.doesNotMatch(text, /[0-9/]/, text);
  assert.ok(!text.includes('npm ci') && !text.includes('could not reach'), text);
}

test('each cause gives the attempt its own plain text, with the same code and technical text, and it is not counted', async (t) => {
  for (const cause of NOT_RUN_CAUSES) {
    const w = await server(t);
    await w.notBuilt(cause);
    const a = w.attempt();
    assert.deepEqual([a.outcome, a.counted, a.fail_code, w.count()], ['env_failed', 0, 'env_failed', 0]);
    assert.equal(a.fail_plain, attemptText(cause));
    assert.equal(a.fail_tech, `environment failure: ${DETAIL}: attempt not counted`);
    plainOnly(a.fail_plain);
  }
});

test('tests that could not run on every try end the attempt with the cause of the last one', async (t) => {
  const w = await server(t);
  await w.run('build', { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] });
  for (const cause of ['memory', 'memory', 'memory', 'too_long']) await w.run('checks', { outcome: 'could_not_run', detail: DETAIL, cause });
  assert.equal(w.attempt().fail_plain, attemptText('too_long'));
  assert.equal(w.count(), 0);
});

test('the third failure in a row asks the question with its cause in plain words', async (t) => {
  const w = await server(t);
  for (const cause of ['memory', 'shutdown', 'packages']) await w.notBuilt(cause);
  const q = w.question();
  assert.equal(q.body_code, 'question_env_cap');
  assert.equal(q.body_plain, questionText('packages'));
  assert.equal(q.body_tech, `environment failed 3 attempts in a row; stopped; last: ${DETAIL}`);
  plainOnly(q.body_plain);
});

test('a cause the server does not know is left out, the result is accepted, and the texts are as without one', async (t) => {
  for (const cause of ['flood', 'toString', 7, null]) {
    for (const [kind, result] of [['build', { outcome: 'env_failed' }], ['checks', { outcome: 'could_not_run' }], ['merge', { outcome: 'error' }]] as const) {
      const parsed = parseResult(kind, { ...result, cause });
      assert.ok(parsed.ok && !('cause' in parsed.value), `${kind} ${String(cause)}`);
    }
    const w = await server(t);
    for (let i = 0; i < 3; i++) await w.notBuilt(cause);
    assert.equal(w.attempt().fail_plain, TODAY.env_failed);
    assert.equal(w.question().body_plain, TODAY.question_env_cap);
  }
  for (const code of ['env_failed', 'question_env_cap'] as const) {
    assert.equal(words(code).plain, TODAY[code]);
    assert.equal(words(code, { cause: 'toString' }).plain, TODAY[code]);
    for (const cause of NOT_RUN_CAUSES) assert.equal(words(code, { cause }).tech, words(code).tech);
  }
});

// ---------- the jobs ----------

/** A repository with packages, and a computer to run its jobs on. */
function repo(t: TestContext) {
  const remote = makeRemote(); const root = folder(t); t.after(() => remote.close());
  const main = pushCommit(remote.remote, { 'package.json': '{}\n' }, 'Add packages');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const env: JobEnv = { home, adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } };
  const task = { id: 'N-1', title: 't', body: '', hint: null, checks: [{ cmd: 'true', expect: 'exit0' }], files: [], allow_test_edits: false };
  const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
  const built = async () => {
    const wt = await createWorktree(home, project, 'N-1', 1);
    mkdirSync(dirname(join(wt.dir, 'src/mine.txt')), { recursive: true });
    writeFileSync(join(wt.dir, 'src/mine.txt'), 'mine\n');
    sh(wt.dir, 'add', 'src/mine.txt'); sh(wt.dir, 'commit', '-qm', 'the attempt');
    return sh(wt.dir, 'rev-parse', 'HEAD');
  };
  const rules = { ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [] };
  const install = { cmd: 'exit 7', timeout_s: 30 };
  const build = (): BuildPayload => ({ kind: 'build', project, task, attempt, install, max_seconds: 60, max_usd: null, role: { provider_kind: 'fake', model: null, effort: 'low' } } as unknown as BuildPayload);
  const checks = (head_sha: string): ChecksPayload => ({ kind: 'checks', project, task, attempt, install, base_sha: main, head_sha, timeout_s: 30, ...rules });
  const merge = (head_sha: string, extra: Partial<MergePayload> = {}): MergePayload => ({ kind: 'merge', project, task, attempt, head_sha, project_stage: 'development', ...extra });
  return { remote, home, env, install, built, build, checks, merge };
}
const cause = (r: JobResult) => (r as { cause?: string }).cause;

test('a build, a tests job and a merge whose install failed say packages', async (t) => {
  const w = repo(t);
  const build = await runBuild(w.env, w.build());
  assert.deepEqual([build.outcome, build.cause], ['env_failed', 'packages'], build.detail);
  const head = await w.built();
  const checks = await runChecksJob(w.env, w.checks(head));
  assert.deepEqual([checks.outcome, checks.cause], ['could_not_run', 'packages'], checks.detail);
  pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const merge = await runMerge(w.env, w.merge(head, { install: w.install }));
  assert.deepEqual([merge.outcome, cause(merge)], ['error', 'packages'], merge.detail);
});

test('an install refused because the computer has no sandbox says no_sandbox, not packages', async (t) => {
  const w = repo(t);
  const env: JobEnv = { ...w.env, sandbox: { platform: 'linux', available: () => false } };
  const checks = await runChecksJob(env, w.checks(await w.built()));
  assert.deepEqual([checks.outcome, checks.cause], ['could_not_run', 'no_sandbox'], checks.detail);
});

test('a merge whose recheck ran too long says too_long', async (t) => {
  const w = repo(t);
  const head = await w.built();
  pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const payload = w.merge(head, { timeout_s: 1 });
  payload.task = { ...payload.task, checks: [{ cmd: 'sleep 30', expect: 'exit0' }] };
  const merge = await mergeAttempt(w.home, payload, () => {}, unsandboxed);
  assert.deepEqual([merge.outcome, merge.cause], ['error', 'too_long'], merge.detail);
});
