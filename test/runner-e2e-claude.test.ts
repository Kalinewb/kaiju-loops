// A task built by the Claude Code adapter commits under both sandboxes and reaches the origin's main line. Claude Code
// and bwrap are stand-ins (no network, no real sandbox): the first reads the settings file it is given and commits, the
// second writes down its arguments and runs what follows `--`. So this shows what each sandbox is told to open, and
// that it covers every file a commit writes. It does not show that a real one holds to it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { makeRemote, remoteMain, sh } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };

function folder(t: TestContext): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-claude-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function program(path: string, code: string): string {
  writeFileSync(path, `#!${process.execPath}\n${code}`);
  chmodSync(path, 0o755);
  return path;
}

const lines = <T>(file: string): T[] => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as T) : []);

interface Settings { sandbox: { filesystem: { allowWrite: string[]; denyWrite?: string[] } } }
interface Run { role: 'build' | 'review'; settings: Settings; wrote: string[] }

/**
 * A stand-in for Claude Code. It writes down the settings file it was given. Asked to build, it commits a file and
 * notes every file of the clone and the worktree that the commit made or changed. Asked to review, it passes.
 */
function claudeStandIn(dir: string): { command: string; runs: () => Run[] } {
  const file = join(dir, 'runs.jsonl');
  const command = program(join(dir, 'claude'), `
const fs = require('node:fs'), { join, resolve } = require('node:path');
const git = (...a) => require('node:child_process').execFileSync('git', a, { encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0 (stand-in)'); process.exit(0); }
const role = JSON.parse(args[args.indexOf('--json-schema') + 1]).title;
const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
let wrote = [];
if (role === 'build') {
  const roots = [process.cwd(), fs.realpathSync(resolve(git('rev-parse', '--git-common-dir')))];
  const files = () => new Map(roots.flatMap((root) => fs.readdirSync(root, { recursive: true }).map((name) => {
    const path = join(root, name), s = fs.lstatSync(path);
    return s.isDirectory() ? [] : [[path, s.ino + ':' + s.size + ':' + s.mtimeMs]];
  }).filter((e) => e.length).map((e) => e[0])));
  const before = files();
  fs.writeFileSync('built.txt', 'built by the stand-in\\n');
  git('add', 'built.txt'); git('commit', '-q', '-m', 'Add built.txt');
  wrote = [...files()].filter(([path, mark]) => before.get(path) !== mark).map(([path]) => path);
}
fs.appendFileSync(${JSON.stringify(file)}, JSON.stringify({ role, settings, wrote }) + '\\n');
const structured_output = role === 'build' ? { summary: 'Added the file.' } : { pass: true, summary: 'Looks right.', findings: [] };
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', structured_output, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));
`);
  return { command, runs: () => lines<Run>(file) };
}

/** A stand-in for bwrap: writes down its arguments, then runs the command after `--` as it is. */
function bwrapStandIn(dir: string): { bwrap: string; calls: () => string[][] } {
  const file = join(dir, 'calls.jsonl');
  const bwrap = program(join(dir, 'bwrap'), `
const all = process.argv.slice(2), end = all.indexOf('--');
require('node:fs').appendFileSync(${JSON.stringify(file)}, JSON.stringify(all.slice(0, end)) + '\\n');
const run = require('node:child_process').spawnSync(all[end + 1], all.slice(end + 2), { stdio: 'inherit' });
process.exit(run.status ?? 1);
`);
  return { bwrap, calls: () => lines<string[]>(file) };
}

const covers = (folders: string[], path: string): boolean => folders.some((f) => path === f || path.startsWith(`${f}/`));

/** The folders bwrap binds writable. */
const writableBinds = (args: string[]): string[] => args.flatMap((a, i) => (a === '--bind' ? [args[i + 2]!] : [])).sort();

/** Whether the last bind that covers the path is a writable one, as bwrap applies them in order. */
function boundWritable(args: string[], path: string): boolean {
  let writable = false;
  args.forEach((a, i) => {
    const at = a === '--bind' || a === '--ro-bind' ? args[i + 2]! : a === '--tmpfs' ? args[i + 1]! : undefined;
    if (at && (at === '/' || covers([at], path))) writable = a === '--bind';
  });
  return writable;
}

/** Whether the settings file opens the path by name. /tmp is left out: the clone of this test lies under it. */
function opened(settings: Settings, path: string): boolean {
  const { allowWrite, denyWrite = [] } = settings.sandbox.filesystem;
  return covers(allowWrite.filter((p) => p !== '/tmp'), path) && !covers(denyWrite, path);
}

test('a Claude Code task commits in its worktree under both sandboxes and is merged to the origin', scripted, async (t) => {
  const dir = folder(t);
  const claude = claudeStandIn(dir);
  const { bwrap, calls } = bwrapStandIn(dir);
  const remote = makeRemote();
  const s = setup();
  const home = folder(t);
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: 'claude-code', adapters: registryOf([createClaudeCodeAdapter({ command: claude.command })]),
    // An empty home folder for the sandbox, so that no sign-in of this machine is read or bound.
    name: 'Test laptop', sandbox: { platform: 'linux', available: () => true, bwrap, home: folder(t) },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, checks: [{ cmd: 'test -f built.txt', expect: 'exit0' }], body: 'Add built.txt.' });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    remote.close(); s.close();
  });
  const clone = join(home, 'repos', 'N', '.git');
  const own = join(clone, 'worktrees', 'N-1-a1');
  const worktree = join(home, 'worktrees', 'N', 'N-1-a1');
  const needed = [worktree, join(clone, 'objects'), join(clone, 'refs'), join(clone, 'logs'), own];

  // The build, on its own, so that its commit can be looked at before the merge removes the worktree.
  assert.equal(await runner.runOnce(), true);
  const job = one<{ result: string }>(s.db, "SELECT result FROM jobs WHERE kind='build'");
  const built = JSON.parse(job.result);
  assert.equal(built.outcome, 'ok', job.result);
  assert.equal(built.head_sha, sh(worktree, 'rev-parse', 'HEAD'));
  assert.equal(built.base_sha, remote.seed);
  assert.deepEqual(built.files_changed, ['built.txt']);

  // Checks, review and merge.
  for (let i = 0; i < 5 && await runner.runOnce(); i++);
  assert.equal(one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'merged');
  assert.deepEqual(all<{ kind: string; state: string }>(s.db, 'SELECT kind, state FROM jobs ORDER BY created_at, rowid').map((j) => [j.kind, j.state]), [['build', 'done'], ['checks', 'done'], ['review', 'done'], ['merge', 'done']]);
  assert.equal(remoteMain(remote.remote), built.head_sha, "the build's commit is on the origin's main line");
  assert.equal(sh(remote.remote, 'show', 'refs/heads/main:built.txt'), 'built by the stand-in');

  const [build, review, ...moreRuns] = claude.runs();
  const [buildArgs, checkArgs, reviewArgs, ...moreCalls] = calls();
  assert.ok(build && review && buildArgs && checkArgs && reviewArgs && !moreRuns.length && !moreCalls.length, 'one process for the build, one for the check, one for the review');
  assert.deepEqual(writableBinds(checkArgs), [worktree], 'the check changes its worktree only');
  assert.deepEqual([build.role, review.role], ['build', 'review']);

  // The build: both sandboxes open the worktree and what a commit writes to.
  assert.deepEqual(writableBinds(buildArgs), [...needed].sort());
  assert.deepEqual([...build.settings.sandbox.filesystem.allowWrite].sort(), [...needed, '/tmp'].sort());
  for (const path of needed) assert.ok(opened(build.settings, path), path);
  // Every file the commit wrote is open in both.
  for (const root of [join(worktree, 'built.txt'), join(clone, 'objects'), join(clone, 'refs'), join(clone, 'logs'), own]) assert.ok(build.wrote.some((path) => covers([root], path)), `the commit wrote under ${root}`);
  for (const path of build.wrote) {
    assert.ok(opened(build.settings, path), `the settings file closes ${path}`);
    assert.ok(boundWritable(buildArgs, path), `bwrap closes ${path}`);
  }
  // Neither opens what makes git start a program or look somewhere else.
  const closed = [clone, join(clone, 'config'), join(clone, 'hooks'), join(clone, 'hooks', 'pre-commit'), join(worktree, '.git'), join(own, 'commondir'), join(own, 'gitdir')];
  for (const path of closed) {
    assert.ok(!opened(build.settings, path), `the settings file opens ${path}`);
    assert.ok(!boundWritable(buildArgs, path), `bwrap opens ${path}`);
  }
  // Also where /tmp, which is open, holds the clone.
  for (const path of closed.slice(1)) assert.ok(covers(build.settings.sandbox.filesystem.denyWrite ?? [], path), `${path} is named as closed`);

  // The review changes nothing.
  assert.deepEqual(writableBinds(reviewArgs), []);
  assert.deepEqual(review.settings.sandbox.filesystem.allowWrite, ['/tmp']);
  for (const path of [...needed, ...closed]) {
    assert.ok(!boundWritable(reviewArgs, path), `bwrap opens ${path} to the review`);
    assert.ok(covers(review.settings.sandbox.filesystem.denyWrite ?? [], path), `the review's settings file leaves ${path} open`);
  }
});
