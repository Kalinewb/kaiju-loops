// A check runs code that nobody has reviewed yet, so it starts in the sandbox. Most cases here use a stand-in for bwrap
// that writes down its arguments and environment, so they hold on any machine; the last ones ask a real sandbox.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registryOf } from '../runner/adapters/index.ts';
import { runBatchJob } from '../runner/batch.ts';
import { runBisectJob } from '../runner/bisect-job.ts';
import { runChecks } from '../runner/checks.ts';
import type { CheckSandbox, RunChecksOptions } from '../runner/checks.ts';
import { RunnerHome, createWorktree, git } from '../runner/git.ts';
import { runChecksJob, runMerge } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { isCleanTree } from '../runner/pass-cache.ts';
import { passThroughSpawner } from '../runner/process.ts';
import { checkSandbox, spawnerForRun } from '../runner/run-sandbox.ts';
import { sandboxStatus } from '../runner/sandbox.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';
import { claimWork } from '../server/engine/claim.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { finishWork } from '../server/engine/report.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import type { CheckSpec, ChecksPayload, ClaimedJob, JobResult, MergePayload, RunnerEvent } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_DATA = join(REPOSITORY, 'data');
const PROJECT = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main' };
const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

interface Call { args: string[]; command: string[]; env: Record<string, string>; cwd: string }

/** A stand-in for bwrap: writes down how it was called, then runs the command after `--`, or only says that it passed. */
function standIn(dir: string, runs: boolean): { bwrap: string; calls: () => Call[] } {
  const file = join(dir, `calls-${runs}.jsonl`), bwrap = join(dir, `bwrap-${runs}`);
  writeFileSync(bwrap, `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const all = process.argv.slice(2), end = all.indexOf('--');
const command = all.slice(end + 1);
appendFileSync(${JSON.stringify(file)}, JSON.stringify({ args: all.slice(0, end), command, env: process.env, cwd: process.cwd() }) + '\\n');
if (${runs}) {
  const run = require('node:child_process').spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
`);
  chmodSync(bwrap, 0o755);
  return { bwrap, calls: () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Call) : []) };
}

/** Sets variables of this process for one test, as the runner's own environment would have them. */
function setVariables(t: TestContext, values: Record<string, string>): void {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  t.after(() => { for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
}

/** A runner's folder with one worktree, another project's clone, the server's data folder, a token and a made-up home. */
async function world(t: TestContext, parent = tmpdir()) {
  const base = realpathSync(mkdtempSync(join(parent, '.vibmngr-checkbox-')));
  const remote = makeRemote();
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const root = join(base, 'runner'), userHome = join(base, 'home'), data = join(base, 'data');
  const home = new RunnerHome(root);
  const project = { ...PROJECT, repo_url: remote.remote };
  const wt = await createWorktree(home, project, 'N-1', 1);
  const token = join(root, 'token');
  const secrets = { key: join(userHome, '.ssh', 'id_ed25519'), token, clone: join(root, 'repos', 'Other', '.git', 'config'), data: join(data, 'vibmngr.db') };
  for (const path of Object.values(secrets)) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'made-up-private-text'); }
  setVariables(t, { VIBMNGR_DATA: data });
  const clone = join(root, 'repos', 'N', '.git');
  const fake = (runs: boolean) => {
    const { bwrap, calls } = standIn(base, runs);
    const options: SandboxOptions = { platform: 'linux', available: () => true, bwrap, home: userHome, hidden: [] };
    return { options, calls };
  };
  const env = (sandbox: SandboxOptions, more: Partial<JobEnv> = {}): JobEnv => ({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now,
    secretFiles: [token], sandbox, ...more,
  });
  const boxed = (sandbox: SandboxOptions) => checkSandbox({ home, secretFiles: [token], sandbox });
  const run = (checks: CheckSpec[], sandbox: SandboxOptions, o: Partial<RunChecksOptions> = {}) => runChecks(checks, { cwd: wt.dir, sandbox: boxed(sandbox), timeoutS: 30, ...o });
  return { base, root, userHome, data, home, project, remote, wt, clone, own: join(clone, 'worktrees', 'N-1-a1'), token, secrets, fake, env, boxed, run };
}
type World = Awaited<ReturnType<typeof world>>;

function commit(dir: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'The attempt');
  return sh(dir, 'rev-parse', 'HEAD');
}

const task = (checks: CheckSpec[]) => ({ id: 'N-1', title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false });
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const checksPayload = (w: World, head: string, checks: CheckSpec[]): ChecksPayload => ({
  kind: 'checks', project: w.project, attempt, task: task(checks), base_sha: w.remote.seed, head_sha: head, timeout_s: 30,
  ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
});
const mergePayload = (w: World, head: string, checks: CheckSpec[]): MergePayload => ({ kind: 'merge', head_sha: head, project_stage: 'development', project: w.project, task: task(checks), attempt });

/** Where a path inside the sandbox leads on the machine (null: nowhere) and whether it can be changed there. */
function inside(args: string[], path: string): { from: string | null; writable: boolean } {
  let place: { from: string | null; writable: boolean } = { from: path, writable: false };
  for (let i = 0; i < args.length; i++) {
    const op = args[i]!;
    const bind = op === '--bind' || op === '--ro-bind';
    if (!bind && !['--tmpfs', '--dev', '--proc'].includes(op)) continue;
    const at = args[bind ? i + 2 : i + 1]!;
    if (at === '/' || path === at || path.startsWith(`${at}/`)) {
      place = bind ? { from: at === '/' ? path : args[i + 1]! + path.slice(at.length), writable: op === '--bind' } : { from: null, writable: false };
    }
    i += bind ? 2 : 1;
  }
  return place;
}

// ---------- every caller goes through the sandbox ----------

test('each of the four callers starts its commands through the spawner it is given, and none starts one directly', scripted, async (t) => {
  // The stand-in runs nothing, so a command that left its mark was started directly.
  const callers: [string, (w: World, check: CheckSpec, sandbox: SandboxOptions) => Promise<unknown>][] = [
    ['the tests job', async (w, check, sandbox) => {
      const head = commit(w.wt.dir, { 'src/mine.txt': 'mine\n' });
      assert.deepEqual(await runChecksJob(w.env(sandbox), checksPayload(w, head, [check])), { outcome: 'passed' });
    }],
    ['the recheck before a merge', async (w, check, sandbox) => {
      const head = commit(w.wt.dir, { 'src/mine.txt': 'mine\n' });
      pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
      assert.equal((await runMerge(w.env(sandbox), mergePayload(w, head, [check]))).outcome, 'merged');
    }],
    ['the batch tests', async (w, check, sandbox) => {
      const result = await runBatchJob(w.env(sandbox), { kind: 'batch', batch_id: 'b1', project: w.project, sha: w.remote.seed, checks: [check], timeout_s: 30 });
      assert.equal(result.outcome, 'green');
    }],
    ['the bisect', async (w, check, sandbox) => {
      const red = pushCommit(w.remote.remote, { 'a.txt': 'a\n' }, 'a');
      const result = await runBisectJob(w.env(sandbox), { kind: 'bisect', project: w.project, green: w.remote.seed, red, merged: [{ task_id: 'T-1', from: w.remote.seed, sha: red }], checks: [check], timeout_s: 30 });
      assert.equal(result.outcome, 'done');
    }],
  ];
  for (const [name, call] of callers) {
    const w = await world(t);
    const { options, calls } = w.fake(false);
    const marker = join(w.base, 'ran-directly');
    const check = exit0(`touch '${marker}'`);
    await call(w, check, options);
    assert.ok(calls().length >= 1, `${name} went through the sandbox`);
    for (const c of calls()) assert.deepEqual(c.command, ['sh', '-c', check.cmd], name);
    assert.equal(existsSync(marker), false, `${name} started nothing directly`);
  }
});

test('a replaced spawner is what starts each command of the recheck, with the stop, process group and short environment of a check', async (t) => {
  const w = await world(t);
  const started: { command: string; args: string[]; detached?: boolean; env: NodeJS.ProcessEnv }[] = [];
  const replaced: CheckSandbox = async () => ({
    spawn: (command, args, options) => {
      started.push({ command, args, detached: options.detached, env: options.env! });
      return passThroughSpawner(process.execPath, ['-e', ''], options);
    },
  });
  const head = commit(w.wt.dir, { 'src/mine.txt': 'mine\n' });
  pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  setVariables(t, { VIBMNGR_MADE_UP_KEY: 'made-up-secret' });
  const result = await mergeAttempt(w.home, mergePayload(w, head, [exit0('false'), exit0('exit 9')]), () => {}, replaced);
  assert.equal(result.outcome, 'merged', 'the replaced spawner answered for both commands');
  assert.deepEqual(started.map((s) => [s.command, s.args, s.detached]), [['sh', ['-c', 'false'], true], ['sh', ['-c', 'exit 9'], true]]);
  for (const s of started) {
    assert.equal(s.env.CI, '1');
    assert.equal(s.env.VIBMNGR_MADE_UP_KEY, undefined);
    assert.equal(s.env.VIBMNGR_DATA, undefined);
  }
});

// ---------- what the sandbox of a check opens and hides ----------

test('the exact arguments for a check: the worktree is writable, the clone and the .git file read-only, the rest hidden', scripted, async (t) => {
  const w = await world(t);
  const { options, calls } = w.fake(false);
  assert.equal((await w.run([exit0('true')], options)).result.outcome, 'passed');
  const ro = (path: string) => ['--ro-bind', path, path], empty = (path: string) => ['--tmpfs', path];
  // Sorted by path, as bwrapArgv does; the code's own data folder is hidden too where it exists.
  const mounts: [string, string[]][] = [
    [w.data, empty(w.data)],
    [join(w.userHome, '.ssh'), empty(join(w.userHome, '.ssh'))],
    ...(['cache', 'repos', 'spool', 'talks', 'worktrees'].map((name) => [join(w.root, name), empty(join(w.root, name))]) as [string, string[]][]),
    [w.clone, ro(w.clone)],
    [w.token, ['--ro-bind', '/dev/null', w.token]],
    [w.wt.dir, ['--bind', w.wt.dir, w.wt.dir]],
    [join(w.wt.dir, '.git'), ro(join(w.wt.dir, '.git'))],
    ...(existsSync(DEFAULT_DATA) ? [[realpathSync(DEFAULT_DATA), empty(realpathSync(DEFAULT_DATA))] as [string, string[]]] : []),
  ];
  mounts.sort(([a], [b]) => (a < b ? -1 : 1));
  assert.deepEqual(calls()[0]!.args, [
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run/user',
    ...mounts.flatMap(([, args]) => args),
    '--unshare-pid', '--die-with-parent', '--new-session',
    '--setenv', 'TMPDIR', '/tmp', '--setenv', 'XDG_STATE_HOME', '/tmp/state', '--setenv', 'XDG_CACHE_HOME', '/tmp/cache', '--setenv', 'XDG_CONFIG_HOME', '/tmp/config',
    // No --unshare-net: a check may still install packages.
  ]);
});

test('an AI run sees its own clone and worktree, and no other worktree, clone or data folder', scripted, async (t) => {
  const w = await world(t);
  const other = await createWorktree(w.home, w.project, 'N-2', 1);
  for (const mode of ['write', 'read'] as const) {
    const { options, calls } = w.fake(false);
    const { spawn } = await spawnerForRun({ cwd: w.wt.dir, runnerHome: w.home, access: { mode, writable: [], tools: ['read'], network: false }, secretFiles: [w.token], signIn: [], options });
    // What an adapter writes for the run, after the sandbox is set up.
    const settings = join(mkdtempSync(join(dirname(w.wt.dir), '.run-N-1-a1-')), 'settings.json');
    writeFileSync(settings, '{}');
    await new Promise((done) => spawn('provider', [], { cwd: w.wt.dir, stdio: 'ignore' }).on('close', done));
    const { args } = calls().at(-1)!;
    assert.deepEqual(inside(args, settings), { from: settings, writable: false });
    assert.deepEqual(inside(args, join(w.wt.dir, 'README.md')), { from: join(w.wt.dir, 'README.md'), writable: mode === 'write' });
    assert.deepEqual(inside(args, join(w.clone, 'config')), { from: join(w.clone, 'config'), writable: false });
    for (const path of [join(other.dir, 'README.md'), w.secrets.clone, w.secrets.data, w.secrets.key]) assert.equal(inside(args, path).from, null, `${mode}: ${path}`);
    assert.ok([null, '/dev/null'].includes(inside(args, w.token).from), 'the token');
  }
});

// ---------- the environment ----------

test('the runner\'s own environment is not in the check\'s: a short list, what the sandbox sets, and caches under /tmp', scripted, async (t) => {
  const w = await world(t);
  setVariables(t, { VIBMNGR_MADE_UP_KEY: 'made-up-secret', ANTHROPIC_API_KEY: 'made-up-secret', LC_MADE_UP: 'C', TZ: 'UTC' });
  const { options, calls } = w.fake(false);
  await w.run([exit0('true')], options);
  const { env } = calls()[0]!;
  const caches = ['npm_config_cache', 'npm_config_store_dir', 'YARN_CACHE_FOLDER', 'BUN_INSTALL_CACHE_DIR', 'PIP_CACHE_DIR', 'UV_CACHE_DIR'];
  const allowed = [
    'PATH', 'HOME', 'USER', 'LANG', 'TZ', 'TERM', 'CI', ...caches,
    'GIT_TERMINAL_PROMPT', 'GIT_ASKPASS', 'GIT_NO_REPLACE_OBJECTS', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
    '__CF_USER_TEXT_ENCODING', // macOS adds it to every process
  ];
  assert.deepEqual(Object.keys(env).filter((name) => !name.startsWith('LC_') && !allowed.includes(name)), []);
  assert.equal(env.PATH, process.env.PATH);
  assert.equal(env.HOME, process.env.HOME);
  assert.equal(env.CI, '1');
  assert.equal(env.TZ, 'UTC');
  assert.equal(env.LC_MADE_UP, 'C');
  assert.doesNotMatch(JSON.stringify(env), /made-up-secret/);
  for (const name of caches) assert.match(env[name]!, /^\/tmp\//, name);
});

test('without a sandbox the environment is still short, and no cache is moved into the shared /tmp', async (t) => {
  const w = await world(t);
  setVariables(t, { VIBMNGR_MADE_UP_KEY: 'made-up-secret' });
  const r = await w.run([exit0(`node -e "console.log(JSON.stringify(process.env))"`)], { platform: 'darwin', home: w.userHome });
  assert.equal(r.result.outcome, 'passed', JSON.stringify(r.result));
  const env = JSON.parse(r.runs[0]!.output) as Record<string, string>;
  assert.equal(env.VIBMNGR_MADE_UP_KEY, undefined);
  assert.equal(env.CI, '1');
  assert.equal(env.npm_config_cache, undefined);
});

// ---------- a machine without a sandbox ----------

test('on Linux without a sandbox no check runs: could_not_run with both wordings, and the try is not counted', async (t) => {
  const w = await world(t);
  const head = commit(w.wt.dir, { 'src/mine.txt': 'mine\n' });
  const marker = join(w.base, 'ran');
  let log = '';
  const events: RunnerEvent[] = [];
  const result = await runChecksJob(w.env({ platform: 'linux', available: () => false }, { log: (s) => { log += s; }, emit: (e) => events.push(e) }), checksPayload(w, head, [exit0(`touch '${marker}'`)]));
  assert.equal(result.outcome, 'could_not_run');
  assert.match(result.detail!, /bubblewrap \(bwrap\) is not available/, 'the technical wording');
  assert.match(result.detail!, /The tests were not run, because this machine cannot keep them inside the project folder/, 'the plain wording');
  assert.ok(log.includes(result.detail!));
  assert.equal(existsSync(marker), false);
  assert.deepEqual(events, []);

  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c); const m = joinMachine(s.db); seedProject(s.db, m.machine_id);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, done: JobResult) => finishWork(ctx, m.machine_id, job.id, { result: done });
  finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] });
  // The tests are run again up to the cap, and the run after that ends the attempt. None of them counts.
  finish(claim(), result);
  for (let i = 0; i < ENV_FAILED_CAP; i++) { c.tick(10 * 60_000); finish(claim(), result); }
  const row = one<{ counted: number; outcome: string }>(s.db, 'SELECT counted, outcome FROM attempts');
  assert.deepEqual([row.counted, row.outcome], [0, 'env_failed']);
  assert.equal(one<{ attempts_count: number }>(s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count, 0);
});

test('allowUnsandboxed lifts the refusal, and on macOS and Windows checks start directly, which the job log says', async (t) => {
  const w = await world(t);
  for (const [options, said] of [
    [{ platform: 'linux', available: () => false, allowUnsandboxed: true }, /sandbox_off: no sandbox .*processes start directly/],
    [{ platform: 'darwin' }, /sandbox_off: no sandbox \(no sandbox on darwin\): processes start directly/],
    [{ platform: 'win32' }, /no sandbox on win32\): processes start directly/],
  ] as const) {
    let log = '';
    const r = await w.run([exit0('echo ran')], { ...options, home: w.userHome }, { log: (s) => { log += s; } });
    assert.equal(r.result.outcome, 'passed', JSON.stringify(r.result));
    assert.match(log, said);
    assert.match(log, /^ran$/m);
  }
});

// ---------- what a timeout and a stop end, and what the results say ----------

const late = (marker: string) => `(sleep 2; touch '${marker}') & sleep 30`;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function endsEverything(w: World, sandbox: SandboxOptions, cmd: (marker: string) => string, marker: (name: string) => string): Promise<void> {
  const timedOut = await w.run([exit0(cmd(marker('after-timeout')))], sandbox, { timeoutS: 0.5 });
  assert.equal(timedOut.result.outcome, 'could_not_run');
  assert.match(timedOut.result.detail!, /longer than/);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 500);
  const stopped = await w.run([exit0(cmd(marker('after-stop')))], sandbox, { signal: stop.signal });
  assert.equal(stopped.result.outcome, 'could_not_run');
  await wait(2500);
  assert.equal(existsSync(marker('after-timeout')), false, 'the timeout ended what the check left running');
  assert.equal(existsSync(marker('after-stop')), false, 'the stop ended what the check left running');
}

test('a timeout and a stop end everything the check started', scripted, async (t) => {
  const w = await world(t);
  await endsEverything(w, w.fake(true).options, late, (name) => join(w.wt.dir, name));
});

test('through the sandbox, passing, failing, flaky and cached checks report as before', scripted, async (t) => {
  const w = await world(t);
  const { options, calls } = w.fake(true);
  const tree = sh(w.wt.dir, 'rev-parse', 'HEAD^{tree}');
  const cache = { treeSha: tree, cacheDir: join(w.base, 'passes'), rerun: true };
  const passed = await w.run([exit0('echo fine'), { cmd: 'echo all 3 passed', expect: 'contains:3 passed' }], options, cache);
  assert.deepEqual(passed.result, { outcome: 'passed' });
  assert.deepEqual(passed.runs.map((r) => [r.report.ok, r.report.exit, r.report.cached, r.report.flaky]), [[true, 0, false, false], [true, 0, false, false]]);
  const cached = await w.run([exit0('echo fine')], options, cache);
  assert.equal(cached.runs[0]!.report.cached, true);
  const failed = await w.run([exit0('echo no; exit 3')], options, cache);
  assert.deepEqual(failed.result, { outcome: 'failed', failed: { cmd: 'echo no; exit 3', exit: 3, output_tail: 'no\n' } });
  const seen = join(w.base, 'seen');
  const flaky = await w.run([exit0(`test -f '${seen}' || { touch '${seen}'; exit 1; }`)], options, { rerun: true });
  assert.deepEqual([flaky.result.outcome, flaky.runs[0]!.report.flaky], ['passed', true]);
  assert.equal(calls().length, 2 + 3 + 2, 'the cached one started nothing');
});

test('a folder that is not there is "could not run", not a crash', async (t) => {
  const w = await world(t);
  const r = await w.run([exit0('true')], { platform: 'darwin' }, { cwd: join(w.base, 'missing') });
  assert.equal(r.result.outcome, 'could_not_run');
  assert.match(r.result.detail!, /missing/);
});

// ---------- the runner's own git commands after a check ----------

/** A submodule in the attempt, filled with a config that names a program: git runs it when it looks into the submodule. */
function trap(w: World, files: Record<string, string> = {}): { head: string; fired: string } {
  const fired = join(w.base, 'fired'), program = join(w.base, 'left-behind');
  writeFileSync(program, `#!/bin/sh\ntouch '${fired}'\n`);
  chmodSync(program, 0o755);
  const sub = join(w.wt.dir, 'sub');
  mkdirSync(sub);
  sh(sub, 'init', '-q'); sh(sub, 'commit', '-q', '--allow-empty', '-m', 'inside');
  const head = commit(w.wt.dir, files);
  sh(sub, 'config', 'core.fsmonitor', program);
  return { head, fired };
}

test('the runner\'s git after a check starts nothing that was left in a submodule folder', scripted, async (t) => {
  const w = await world(t);
  const { head, fired } = trap(w);
  execFileSync('git', ['status', '--porcelain'], { cwd: w.wt.dir, stdio: 'ignore' });
  assert.equal(existsSync(fired), true, 'the trap works: a plain git status springs it');
  rmSync(fired);
  assert.equal(await isCleanTree(w.wt.dir, sh(w.wt.dir, 'rev-parse', 'HEAD^{tree}')), true);
  assert.equal((await runChecksJob(w.env(w.fake(true).options), checksPayload(w, head, [exit0('true')]))).outcome, 'passed');
  assert.equal(existsSync(fired), false);
});

test('a merge that ends in a conflict starts nothing from a submodule folder either', scripted, async (t) => {
  const w = await world(t);
  const { head, fired } = trap(w, { 'src/same.txt': 'mine\n' });
  pushCommit(w.remote.remote, { 'src/same.txt': 'theirs\n' }, 'newer work');
  const result = await mergeAttempt(w.home, mergePayload(w, head, []), () => {}, w.boxed(w.fake(true).options));
  assert.deepEqual([result.outcome, result.files], ['conflict', ['src/same.txt']]);
  assert.equal(existsSync(fired), false);
});

// ---------- with a real sandbox ----------

const here = sandboxStatus();
const real = { skip: !here.sandboxed && `bwrap cannot start a sandbox here: ${here.tech}` };
// Their folders are in the repository, not under /tmp: the sandbox's private /tmp would keep them out without any hiding.

test('in a real sandbox a check cannot read the keys, the token, another project or the data, and writes only its worktree', real, async (t) => {
  const w = await world(t, REPOSITORY);
  const outside = [join(w.root, 'planted'), join(w.userHome, 'planted'), join(w.base, 'planted'), join(w.data, 'planted'), join(w.root, 'repos', 'Other', 'planted')];
  const script = `
    const fs = require('node:fs');
    const [secrets, outside] = JSON.parse(process.argv[1]);
    const tries = (f) => { try { return f(); } catch { return false; } };
    for (const path of outside) tries(() => fs.writeFileSync(path, 'x'));
    fs.mkdirSync(process.env.npm_config_cache, { recursive: true });
    fs.writeFileSync(process.env.npm_config_cache + '/kept', 'x');
    fs.writeFileSync('built.txt', 'built');
    console.log(JSON.stringify(secrets.map((path) => tries(() => fs.readFileSync(path, 'utf8').includes('made-up-private-text')))));`;
  writeFileSync(join(w.wt.dir, 'probe.cjs'), script);
  const cmd = `'${process.execPath}' -e "$(cat probe.cjs)" '${JSON.stringify([Object.values(w.secrets), outside])}'`;
  const r = await w.run([exit0(cmd)], { home: w.userHome });
  assert.equal(r.result.outcome, 'passed', JSON.stringify(r.result));
  assert.deepEqual(JSON.parse(r.runs[0]!.output), [false, false, false, false]);
  for (const path of outside) assert.equal(existsSync(path), false, path);
  assert.equal(readFileSync(join(w.wt.dir, 'built.txt'), 'utf8'), 'built');
});

test('in a real sandbox a check cannot change the clone or the git files, and the next git command starts nothing', real, async (t) => {
  const w = await world(t, REPOSITORY);
  const fired = join(w.base, 'fired');
  const config = readFileSync(join(w.clone, 'config'), 'utf8');
  const hook = `printf '#!/bin/sh\\ntouch ${fired}\\n' > '${w.clone}/hooks/post-checkout' && chmod +x '${w.clone}/hooks/post-checkout'`;
  const tries = [
    `echo '[core]\n\tfsmonitor = touch ${fired}' >> '${w.clone}/config'`, hook, 'echo gitdir: /tmp > .git', 'rm -f .git', `echo x > '${w.own}/commondir'`, `echo x > '${w.own}/config.worktree'`,
  ];
  for (const cmd of tries) assert.equal((await w.run([exit0(cmd)], { home: w.userHome })).result.outcome, 'failed', cmd);
  assert.equal(readFileSync(join(w.clone, 'config'), 'utf8'), config);
  assert.equal(existsSync(join(w.clone, 'hooks', 'post-checkout')), false);
  await git(w.wt.dir, ['status', '--porcelain']);
  await git(w.wt.dir, ['checkout', '-q', '--detach']);
  assert.equal(existsSync(fired), false);
});

test('in a real sandbox a timeout and a stop also end what left the check\'s process group', real, async (t) => {
  const w = await world(t, REPOSITORY);
  await endsEverything(w, { home: w.userHome }, (marker) => `setsid sh -c "sleep 2; touch '${marker}'" & sleep 30`, (name) => join(w.wt.dir, name));
});
