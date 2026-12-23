// A cut through a key leaves a rest that is no longer recognised, so the output of a project's commands is hidden before
// its end is kept. Boundary value testing: the key stands at every place across each edge. Every key here is made up, and
// none stands in a command's own text: the commands read what they print from a file outside the work folder.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { Spawner } from '../runner/adapters/types.ts';
import { runBatchJob } from '../runner/batch.ts';
import { runBisectJob } from '../runner/bisect-job.ts';
import { runChecks } from '../runner/checks.ts';
import type { RunChecksOptions } from '../runner/checks.ts';
import { RunnerHome, createWorktree, git } from '../runner/git.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { installPackages } from '../runner/install.ts';
import { runChecksJob, runMerge } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { exec } from '../runner/process.ts';
import { checkSandbox } from '../runner/run-sandbox.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { CheckSpec, InstallSpec } from '../shared/runner-api.ts';
import { unsandboxed } from './helpers/checks.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the commands are shell commands' };

/** Capitals and digits that stand nowhere else in the outputs built here. */
const KEY = 'made-up-KEY-Q7Z9X3W5V1J8';
/** The end of the key: what a cut leaves behind, unless it goes through the key's last characters. */
const REST = KEY.slice(-10);
const MAX_BYTES = 256 * 1024;

/** An output whose last `n` characters start `k` characters into the key: 0 keeps the whole key, its length none of it. */
function across(n: number, k: number): { text: string; hidden: string } {
  const before = `${'b'.repeat(50)} `, after = '.'.repeat(n - (KEY.length - k));
  return { text: `${before}${KEY}${after}`, hidden: `${before}***${after}` };
}

const offsets = Array.from({ length: KEY.length + 1 }, (_, k) => k);

function folder(t: TestContext) {
  const base = tempDir('vibmngr-hide-');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const work = join(base, 'work'), file = join(base, 'output');
  mkdirSync(work);
  return { base, work, file, cat: `cat "${file}"` };
}

async function checked(cwd: string, spec: CheckSpec, o: Partial<RunChecksOptions> = {}) {
  let log = '';
  const r = await runChecks([spec], { cwd, sandbox: unsandboxed, timeoutS: 30, hide: [KEY], log: (s) => { log += s; }, ...o });
  return { ...r, log };
}

test('a key anywhere across the edge of the last 4,000 characters leaves no piece in the failed result', scripted, async (t) => {
  const { work, file, cat } = folder(t);
  for (const k of offsets) {
    const { text, hidden } = across(4000, k);
    writeFileSync(file, text);
    const r = await checked(work, { cmd: `${cat}; exit 1`, expect: 'exit0' });
    assert.equal(r.result.failed!.output_tail, hidden.slice(-4000), `${k} characters outside`);
    assert.equal(r.runs[0]!.output, hidden);
  }
});

test('a key anywhere across the edge of the last 20,000 characters leaves no piece in the job log', scripted, async (t) => {
  const { work, file, cat } = folder(t);
  for (const k of offsets) {
    const { text, hidden } = across(20_000, k);
    writeFileSync(file, text);
    const cmd = `${cat}; exit 1`;
    const r = await checked(work, { cmd, expect: 'exit0' });
    assert.equal(r.log, `$ ${cmd}\n${hidden.slice(-20_000)}\n`, `${k} characters outside`);
  }
});

test('a key anywhere across the edge of the last 3,000 characters leaves no piece in why the install failed', scripted, async (t) => {
  const { base, file, cat } = folder(t);
  const remote = makeRemote();
  t.after(() => remote.close());
  // With a package file on the main line, a failed install stops the work.
  pushCommit(remote.remote, { 'package.json': '{}\n' }, 'Packages');
  const home = new RunnerHome(join(base, 'runner'));
  const wt = await createWorktree(home, { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' }, 'N-1', 1);
  const install: InstallSpec = { cmd: `${cat}; exit 1`, timeout_s: 30 };
  for (const k of offsets) {
    const { text, hidden } = across(3000, k);
    writeFileSync(file, text);
    let log = '';
    const why = await installPackages({ home, hide: [KEY], sandbox: { platform: 'darwin' }, log: (s) => { log += s; } }, wt.dir, 'main', install);
    assert.equal(why, `The project's packages could not be installed: "${install.cmd}" ended with exit 1. The end of its output:\n${hidden.slice(-3000)}`, `${k} characters outside`);
    assert.ok(!log.includes(REST), `${k} characters outside: a piece is in the job log`);
  }
});

test('a key across the edge of what exec keeps leaves no piece, on the normal and on the error output', scripted, async (t) => {
  const { file, cat } = folder(t);
  for (const k of [1, KEY.length / 2, KEY.length - 1]) {
    const { text, hidden } = across(MAX_BYTES, k);
    writeFileSync(file, text);
    for (const [cmd, stream] of [[cat, 'stdout'], [`${cat} >&2`, 'stderr']] as const) {
      const r = await exec('sh', ['-c', cmd], { hide: [KEY] });
      assert.equal(r.hidden![stream], hidden.slice(-MAX_BYTES), `${stream}, ${k} characters outside`);
      // What the program really printed is kept as before.
      assert.equal(r[stream], text.slice(-MAX_BYTES), `${stream}, ${k} characters outside`);
    }
  }
});

/** A stand-in program whose output arrives in exactly these pieces. */
function feeding(out: Buffer[], err: Buffer[]): Spawner {
  return () => {
    const stream = () => Object.assign(new EventEmitter(), { destroy: () => {} });
    const child = Object.assign(new EventEmitter(), { stdout: stream(), stderr: stream(), stdin: { on: () => {}, end: () => {}, destroy: () => {} }, kill: () => true });
    setImmediate(() => {
      for (const piece of out) child.stdout.emit('data', piece);
      for (const piece of err) child.stderr.emit('data', piece);
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    return child as unknown as ChildProcess;
  };
}

test('a key in two pieces, also split inside a character of several bytes, is hidden, and other text is not damaged', async () => {
  const key = 'made-up-k€y-🔑-value';
  const text = `é € ${key} é 🔑 end`, hidden = 'é € *** é 🔑 end';
  const bytes = Buffer.from(text);
  for (let at = 1; at < bytes.length; at++) {
    const pieces = [bytes.subarray(0, at), bytes.subarray(at)];
    const r = await exec('stand-in', [], { hide: [key], spawn: feeding(pieces, pieces) });
    assert.deepEqual([r.stdout, r.stderr, r.hidden], [text, text, { stdout: hidden, stderr: hidden }], `split at byte ${at}`);
    // Without `hide` a character in two pieces is put together too.
    const plain = await exec('stand-in', [], { spawn: feeding(pieces, []) });
    assert.equal(plain.stdout, text, `split at byte ${at}`);
  }
  // Output that ends inside a character, or with the start of a key, is sent as it is.
  const cut = await exec('stand-in', [], { hide: [key], spawn: feeding([Buffer.from('made-up-k'), Buffer.from('€').subarray(0, 1)], [Buffer.from('made-up-')]) });
  assert.deepEqual(cut.hidden, { stdout: 'made-up-k\uFFFD', stderr: 'made-up-' });
});

test('a contains: check is judged on what the command really printed', scripted, async (t) => {
  const { work, file, cat } = folder(t);
  writeFileSync(file, `token ${KEY}\n`);
  const found = await checked(work, { cmd: cat, expect: `contains:${KEY}` });
  assert.equal(found.result.outcome, 'passed');
  assert.equal(found.runs[0]!.output, 'token ***\n');
  assert.ok(!found.log.includes(`token ${KEY}`));
  const marks = await checked(work, { cmd: cat, expect: 'contains:***' });
  assert.equal(marks.result.outcome, 'failed');
  assert.equal(marks.result.failed!.output_tail, 'token ***\n');
});

test('a command that moved the commit leaves no piece', scripted, async (t) => {
  const { work, file, cat } = folder(t);
  await git(work, ['init', '-q']);
  await git(work, ['commit', '-q', '--allow-empty', '-m', 'first']);
  for (const k of [1, KEY.length / 2, KEY.length - 1]) {
    const head = (await git(work, ['rev-parse', 'HEAD'])).out;
    const { text, hidden } = across(4000, k);
    writeFileSync(file, text);
    const r = await checked(work, { cmd: `${cat}; git commit -q --allow-empty -m moved`, expect: 'exit0' }, { expectedCommit: head });
    assert.equal(r.result.failed!.output_tail, hidden.slice(-4000), `${k} characters outside`);
    assert.equal(r.runs[0]!.output, hidden);
  }
});

test('a sandbox that did not start and prints the key leaves no piece', scripted, async (t) => {
  const { base, work, file } = folder(t);
  const bwrap = join(base, 'bwrap'), userHome = join(base, 'home');
  mkdirSync(userHome);
  await git(work, ['init', '-q']);
  // The reason is cut to its first 4,000 characters: the filler puts the key across that edge.
  const lead = 'The tests could not be run on this machine: the place they run in did not start. (the sandbox did not start: bwrap: ';
  writeFileSync(file, `bwrap: ${'.'.repeat(4000 - lead.length - KEY.length / 2)}${KEY}\n`);
  writeFileSync(bwrap, `#!${process.execPath}
const { readFileSync, writeSync } = require('node:fs');
const all = process.argv.slice(2), end = all.indexOf('--'), at = all.indexOf('--json-status-fd');
const command = all.slice(end + 1);
if (at >= 0 && at < end) writeSync(Number(all[at + 1]), '{"child-pid":2}\\n');
if (command[1] !== '--version') { process.stderr.write(readFileSync(${JSON.stringify(file)})); process.exit(1); }
if (at >= 0 && at < end) writeSync(Number(all[at + 1]), '{"exit-code":0}\\n');
`);
  chmodSync(bwrap, 0o755);
  const sandbox = checkSandbox({ home: new RunnerHome(join(base, 'runner')), sandbox: { platform: 'linux', bwrap, home: userHome, hidden: [] } });
  const r = await checked(work, { cmd: 'true', expect: 'exit0' }, { sandbox });
  assert.equal(r.result.outcome, 'could_not_run');
  assert.ok(r.result.detail!.startsWith(lead), r.result.detail);
  assert.ok(r.result.detail!.endsWith('***)'), r.result.detail!.slice(-40));
  assert.ok(!`${r.result.detail}${r.log}${r.runs[0]!.output}`.includes(KEY.slice(0, 8)), 'a piece of the key is left');
});

test('every job that runs a project\'s commands hides before it cuts', scripted, async (t) => {
  const { base, file, cat } = folder(t);
  const remote = makeRemote();
  t.after(() => remote.close());
  const main = pushCommit(remote.remote, { 'package.json': '{}\n', 'src/mine.txt': 'old\n' }, 'A project');
  // Half of the key is outside the last 20,000 characters, which is what the job log keeps of a command.
  writeFileSync(file, across(20_000, KEY.length / 2).text);
  const printAndFail: CheckSpec = { cmd: `${cat}; exit 1`, expect: 'exit0' };
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const home = new RunnerHome(join(base, 'runner'));
  let log = '';
  const env: JobEnv = {
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { log += s; },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, hide: [KEY],
  };
  const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
  const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [printAndFail], files: [], allow_test_edits: false };
  const hiddenIn = (where: string) => {
    assert.match(log, /\.\.\./, `${where}: the command ran`);
    assert.ok(!log.includes(REST), `a piece of the key is in the job log of ${where}`);
    log = '';
  };
  const change = async () => {
    const wt = await createWorktree(home, project, 'N-1', 1);
    writeFileSync(join(wt.dir, 'src/mine.txt'), 'new\n');
    sh(wt.dir, 'commit', '-q', '-a', '-m', 'The attempt');
    return sh(wt.dir, 'rev-parse', 'HEAD');
  };
  const checksJob = (head: string, install?: InstallSpec) => runChecksJob(env, {
    kind: 'checks', project, attempt, task, base_sha: main, head_sha: head, timeout_s: 30, install,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });

  assert.equal((await checksJob(await change())).outcome, 'failed');
  hiddenIn('the tests job');
  const refused = await checksJob(await change(), { cmd: printAndFail.cmd, timeout_s: 30 });
  assert.ok(!refused.detail!.includes(REST), refused.detail);
  hiddenIn('the install of the tests job');
  assert.equal((await runBatchJob(env, { kind: 'batch', batch_id: 'b1', project, sha: main, checks: [printAndFail], timeout_s: 30 })).outcome, 'red');
  hiddenIn('the whole suite');

  const head = await change();
  const theirs = pushCommit(remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const bisected = await runBisectJob(env, { kind: 'bisect', project, green: main, red: theirs, merged: [{ task_id: 'N-2', from: main, sha: theirs }], checks: [printAndFail], timeout_s: 30 });
  assert.equal(bisected.outcome, 'done');
  hiddenIn('the search for the change that broke the tests');
  // The search may have taken the newer change out again: the merge needs newer work near its own.
  pushCommit(remote.remote, { 'src/newest.txt': 'newest\n' }, 'newest work');
  const merged = await runMerge(env, { kind: 'merge', head_sha: head, project_stage: 'development', project, attempt, task });
  assert.equal(merged.outcome, 'conflict', log);
  hiddenIn('the tests before a merge');
});

// Through a real runner and server.

const PROXY_NAMES = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
/** No four characters in a row of it can turn up by chance in an id or a time. */
const PASSWORD = 'Zq~Jx!Wv~Kq!Zj~Xw!Qv~Jz!';

test('through a real runner and server, a proxy password across the 4,000-character edge is in no table and no log file', scripted, async (t) => {
  const before = PROXY_NAMES.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of before) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });
  for (const name of PROXY_NAMES) delete process.env[name];
  process.env.HTTPS_PROXY = `http://proxyname:${PASSWORD}@proxy.invalid:3128`;
  const { file, cat } = folder(t);
  const after = '@proxy.invalid\n';
  writeFileSync(file, `proxy http://proxyname:${PASSWORD}${after}${'.'.repeat(4000 - after.length - 12)}`);

  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: 20,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.', checks: [{ cmd: `${cat}; exit 1`, expect: 'exit0' }] });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  assert.equal(await runner.runOnce(), true); // the build
  assert.equal(await runner.runOnce(), true); // the tests

  const logs = join(s.dir, 'logs');
  const tables = all<{ name: string }>(s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  const stored = [
    ...tables.map((table) => JSON.stringify(all(s.db, `SELECT * FROM "${table.name}"`))),
    ...(existsSync(logs) ? readdirSync(logs).flatMap((id) => readdirSync(join(logs, id)).map((f) => readFileSync(join(logs, id, f), 'utf8'))) : []),
  ].join('\n');
  assert.match(stored, /proxy http:\/\/proxyname:\*\*\*@proxy\.invalid/, 'the output is stored');
  // The failed result is stored too: its 4,000 characters start inside the address, after the hidden password.
  assert.match(stored, /output_tail[\\":]+roxyname:\*\*\*@proxy\.invalid/);
  for (let at = 0; at + 4 <= PASSWORD.length; at++) assert.ok(!stored.includes(PASSWORD.slice(at, at + 4)), `"${PASSWORD.slice(at, at + 4)}" of the password is stored`);
});

test('without `hide` the output, the result and the job log are what the command printed', scripted, async (t) => {
  const { work, file, cat } = folder(t);
  const { text } = across(4000, KEY.length / 2);
  writeFileSync(file, text);
  const r = await exec('sh', ['-c', cat]);
  assert.deepEqual(r, { code: 0, signal: null, stdout: text, stderr: '', timedOut: false, error: undefined });
  const cmd = `${cat}; exit 1`;
  const failed = await checked(work, { cmd, expect: 'exit0' }, { hide: undefined });
  assert.equal(failed.result.failed!.output_tail, text.slice(-4000));
  assert.equal(failed.runs[0]!.output, text);
  assert.equal(failed.log, `$ ${cmd}\n${text}\n`);
});
