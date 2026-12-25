// What the sandbox of a real job opens and hides. A runner takes a task from a server and does it with a stand-in for
// bwrap that writes down its arguments and runs the command after `--`, so this needs no sandbox. What the arguments
// mean for one path is worked out by `inside`. The last test asks a real sandbox, where one can start.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJoinCode } from '../server/engine/machines.ts';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf, signInFor } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleRun } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { passThroughSpawner as theOne } from '../runner/process.ts';
import { passThroughSpawner, sandboxStatus } from '../runner/sandbox.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';
import { makeRemote, sh } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));
const CHECKS = [{ cmd: 'test -f built.txt', expect: 'exit0' }];
/** What the owner's own Claude Code sessions run or obey. */
const PROTECTED = ['settings.json', 'settings.local.json', 'CLAUDE.md', 'hooks', 'agents', 'commands', 'skills', 'plugins'];

/** A folder of its own, with no links in its path. */
function folder(t: TestContext, parent: string): string {
  const path = realpathSync(mkdtempSync(join(parent, '.vibmngr-wiring-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function program(path: string, code: string): string {
  writeFileSync(path, `#!${process.execPath}\n${code}`);
  chmodSync(path, 0o755);
  return path;
}

interface Call {
  /** The arguments before `--`. */
  args: string[];
  command: string[];
  askpass?: string;
  /** What was in each file that is shown at another path than its own. */
  copies: Record<string, string>;
}

/** A stand-in for bwrap: writes down how it was called, then runs the command as it is. */
function standIn(dir: string): { bwrap: string; calls: () => Call[] } {
  const file = join(dir, 'calls.jsonl');
  const bwrap = program(join(dir, 'bwrap'), `
const { appendFileSync, readFileSync } = require('node:fs');
const all = process.argv.slice(2), end = all.indexOf('--');
const args = all.slice(0, end), command = all.slice(end + 1), copies = {};
args.forEach((a, i) => { if (a === '--bind' && args[i + 1] !== args[i + 2]) copies[args[i + 2]] = readFileSync(args[i + 1], 'utf8'); });
appendFileSync(${JSON.stringify(file)}, JSON.stringify({ args, command, askpass: process.env.GIT_ASKPASS, copies }) + '\\n');
const run = require('node:child_process').spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
process.exit(run.status ?? 1);
`);
  return { bwrap, calls: () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Call) : []) };
}

/** A stand-in for Claude Code: commits a file when it is asked to build, and passes a review. */
function claudeStandIn(dir: string): string {
  return program(join(dir, 'claude'), `
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0 (stand-in)'); process.exit(0); }
const { title } = JSON.parse(args[args.indexOf('--json-schema') + 1]);
if (title === 'build') {
  require('node:fs').writeFileSync('built.txt', 'built\\n');
  const git = (...a) => require('node:child_process').execFileSync('git', a);
  git('add', 'built.txt'); git('commit', '-q', '-m', 'Add built.txt');
}
const structured_output = title === 'build' ? { summary: 'Done.' } : { pass: true, summary: 'Looks right.', findings: [] };
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', structured_output, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));
`);
}

interface Place { from: string | null; writable: boolean }
/** Where a path inside the sandbox leads on the machine (null: nowhere, what is written there is gone) and whether the run can change it. */
function inside(args: string[], path: string): Place {
  let place: Place = { from: path, writable: false };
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
const writableBinds = (args: string[]): string[] => args.flatMap((a, i) => (a === '--bind' ? [args[i + 2]!] : [])).sort();

interface Setup { adapter: ProviderAdapter; sandbox: SandboxOptions; parent?: string; body?: string }
/** A server with one task, and a runner that has joined it. */
async function world(t: TestContext, o: Setup) {
  const s = setup();
  const remote = makeRemote();
  const home = folder(t, o.parent ?? tmpdir());
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: o.adapter.kind, adapters: registryOf([o.adapter]), name: 'Test laptop', sandbox: o.sandbox,
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, checks: CHECKS, body: o.body ?? 'Add built.txt.' });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    remote.close(); s.close();
  });
  const clone = join(home, 'repos', 'N', '.git');
  return {
    db: s.db, runner, home, token: config.tokenFile, clone, own: join(clone, 'worktrees', 'N-1-a1'), worktree: join(home, 'worktrees', 'N', 'N-1-a1'),
    logs: () => readdirSync(join(s.dir, 'logs')).map((job) => readFileSync(join(s.dir, 'logs', job, 'job.log'), 'utf8')).join('\n'),
    runAll: async () => { while (await runner.runOnce()); assert.equal(one<any>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'merged'); },
  };
}
const gitFolders = (w: { clone: string; own: string; worktree: string }) => [w.worktree, join(w.clone, 'objects'), join(w.clone, 'refs'), join(w.clone, 'logs'), w.own];

/** A home folder with a Claude Code login, and with the protected entries or without them. */
function claudeHome(t: TestContext, entries: boolean): string {
  const home = join(folder(t, tmpdir()), 'home');
  const at = (name: string) => join(home, '.claude', name);
  write(at('.credentials.json'), '{"fake":"sign-in"}');
  write(at('projects/other/memory/MEMORY.md'), 'remembered');
  write(at('shell-snapshots/snapshot.sh'), 'true');
  write(join(home, '.claude.json'), JSON.stringify({ userID: 'someone', mcpServers: { mail: { command: 'mail-server', env: { KEY: 'planted-fake-value' } } }, projects: { '/other': { history: ['private'] } } }));
  if (entries) {
    for (const name of ['settings.json', 'settings.local.json']) write(at(name), '{}');
    for (const name of ['hooks', 'agents', 'commands', 'skills', 'plugins']) write(at(`${name}/one`), 'the owner\'s');
    write(join(home, 'dotfiles', 'CLAUDE.md'), 'the owner\'s'); // kept elsewhere and linked, as many people do
    symlinkSync(join(home, 'dotfiles', 'CLAUDE.md'), at('CLAUDE.md'));
  }
  return home;
}

test('a fake-provider build goes through the sandbox, commits, and can change only its worktree and the git folders a commit needs', scripted, async (t) => {
  const { bwrap, calls } = standIn(folder(t, tmpdir()));
  const runs: RoleRun[] = [];
  const adapter: ProviderAdapter = { ...fakeAdapter, run: (r) => { runs.push(r); return fakeAdapter.run(r); } };
  const body = `FAKE-SCRIPT: ${JSON.stringify({ files: [{ path: 'built.txt', content: 'built\n' }], commit: 'Add built.txt' })}`;
  const w = await world(t, { adapter, body, sandbox: { platform: 'linux', available: () => true, bwrap } });
  assert.equal(await w.runner.runOnce(), true);

  const job = one<any>(w.db, 'SELECT result FROM jobs');
  assert.equal(JSON.parse(job.result).outcome, 'ok', job.result);
  assert.equal(sh(w.worktree, 'log', '-1', '--format=%s'), 'Add built.txt');
  assert.deepEqual(calls().map((c) => c.command.slice(0, 2)), [['git', 'add'], ['git', 'commit']]);
  for (const { args, askpass } of calls()) {
    assert.deepEqual(writableBinds(args), gitFolders(w).sort());
    const closed = [
      'config', 'config.worktree', 'hooks', 'hooks/pre-commit', 'HEAD', 'info/attributes', 'worktrees/N-1-a2/HEAD', 'worktrees/N-1-a1/commondir', 'worktrees/N-1-a1/gitdir',
    ].map((name) => join(w.clone, name));
    // Seen, because git needs them, also with the runner's folder under /tmp; not changeable, also when missing.
    for (const path of [...closed, join(w.worktree, '.git')]) assert.deepEqual(inside(args, path), { from: path, writable: false }, path);
    for (const path of [join(w.worktree, 'built.txt'), join(w.own, 'index'), join(w.clone, 'refs/heads/loop/N-1-a1')]) assert.deepEqual(inside(args, path), { from: path, writable: true }, path);
    assert.ok(!args.includes('--unshare-net'), 'the provider can reach its model');
    assert.equal(askpass, 'true', 'git is set up as for the runner itself');
  }
  assert.deepEqual(runs.map((r) => r.access), [{ mode: 'write', writable: [w.worktree], tools: ['read', 'edit', 'shell'], network: false }], 'the adapter still keeps the tools off the network');
  assert.equal(passThroughSpawner, theOne, 'there is one pass-through');
});

for (const [where, parent] of [['under /tmp', '/tmp'], ['elsewhere', REPOSITORY]] as const) {
  for (const entries of [true, false]) {
    test(`a Claude Code build and review, with the runner's folder ${where} and the owner's Claude entries ${entries ? 'there' : 'missing'}`, scripted, async (t) => {
      const dir = folder(t, tmpdir());
      const { bwrap, calls } = standIn(dir);
      const home = claudeHome(t, entries);
      const login = join(home, '.claude');
      const before = readdirSync(login);
      const w = await world(t, { parent, adapter: createClaudeCodeAdapter({ command: claudeStandIn(dir) }), sandbox: { platform: 'linux', available: () => true, bwrap, home } });
      await w.runAll();

      const [build, checks, review, ...more] = calls();
      assert.ok(build && checks && review && !more.length, 'one process for each');
      assert.deepEqual(checks.command, ['sh', '-c', CHECKS[0]!.cmd]);
      assert.deepEqual(writableBinds(checks.args), [w.worktree], 'a check changes its worktree only, and gets no sign-in');
      const signIn = [join(login, '.credentials.json'), join(home, '.claude.json')];
      assert.deepEqual(writableBinds(build.args), [...gitFolders(w), ...signIn].sort());
      assert.deepEqual(writableBinds(review.args), [...signIn].sort(), 'a review changes no files of the project');
      assert.deepEqual(inside(review.args, join(w.worktree, 'built.txt')), { from: join(w.worktree, 'built.txt'), writable: false });

      for (const { args, command, copies } of [build, review]) {
        // The runner's own token.
        assert.ok(existsSync(w.token));
        assert.ok([null, '/dev/null'].includes(inside(args, w.token).from), 'the token is hidden');
        assert.ok(args.join(' ').includes(`--ro-bind /dev/null ${w.token}`), 'by name, wherever it is');
        // The file with the run's settings.
        const settings = command[command.indexOf('--settings') + 1]!;
        assert.ok(settings.startsWith(`${dirname(w.worktree)}/`), settings);
        assert.deepEqual(inside(args, settings), { from: settings, writable: false });

        // The login: renewed where it is. What the owner's sessions run or obey is read-only, or not the owner's folder at all.
        assert.deepEqual(inside(args, signIn[0]!), { from: signIn[0]!, writable: true });
        for (const name of PROTECTED) {
          const path = join(login, name);
          const real = name === 'CLAUDE.md' ? join(home, 'dotfiles', 'CLAUDE.md') : path;
          assert.deepEqual(inside(args, path), { from: entries ? real : null, writable: false }, name);
          if (entries && name !== 'CLAUDE.md' && !name.endsWith('.json')) assert.deepEqual(inside(args, join(path, 'new')), { from: join(path, 'new'), writable: false }, name);
        }
        for (const name of ['projects/other/memory/MEMORY.md', 'shell-snapshots/snapshot.sh', 'sessions/new', '.oauth_refresh.lock', 'anything-new']) {
          assert.equal(inside(args, join(login, name)).from, null, `${name} is the run's own`);
        }
        // The settings file in the home folder is a copy without the owner's servers and projects, gone after the run.
        const shown = inside(args, signIn[1]!);
        assert.notEqual(shown.from, signIn[1]);
        assert.deepEqual(JSON.parse(copies[signIn[1]!]!), { userID: 'someone' });
        assert.equal(existsSync(shown.from!), false);
      }
      assert.deepEqual(readdirSync(login), before, 'nothing was added to the owner\'s folder');
    });
  }
}

test('a provider without a sign-in on the machine, and a machine without one, open nothing in the home folder', scripted, (t) => {
  const scratch = folder(t, tmpdir());
  assert.deepEqual(signInFor('fake', claudeHome(t, true), scratch), []);
  assert.deepEqual(signInFor('claude-code', folder(t, tmpdir()), scratch), []);
  assert.deepEqual(readdirSync(scratch), []);
});

for (const [what, refused, tech, plain] of [
  ['no sandbox', { available: () => false }, /bubblewrap \(bwrap\) is not available/, /cannot keep it inside the project folder/],
  ['a folder that must not be opened', { available: () => true, extraWritable: ['/'] }, /it is the whole system/, /more of this machine than its work needs/],
] as const) {
  test(`with ${what} a build ends as a failure of the machine, in both wordings, and nothing is run`, scripted, async (t) => {
    const { bwrap, calls } = standIn(folder(t, tmpdir()));
    let runs = 0;
    const adapter: ProviderAdapter = { ...fakeAdapter, run: (r) => { runs++; return fakeAdapter.run(r); } };
    const sandbox: SandboxOptions = { ...refused, extraWritable: 'extraWritable' in refused ? [...refused.extraWritable] : [], platform: 'linux', bwrap };
    // A computer that says it refuses builds is given none. So it says hello while it may still go on without a sandbox,
    // and the permission is then taken away.
    sandbox.allowUnsandboxed = true;
    const w = await world(t, { adapter, sandbox });
    await w.runner.connect();
    delete sandbox.allowUnsandboxed;
    assert.equal(await w.runner.runOnce(), true);

    const result = JSON.parse(one<any>(w.db, 'SELECT result FROM jobs').result);
    assert.equal(result.outcome, 'env_failed', 'a result, not a crash');
    assert.match(result.detail, tech);
    assert.match(result.detail, plain);
    const attempt = one<any>(w.db, 'SELECT * FROM attempts');
    assert.equal(attempt.outcome, 'env_failed');
    assert.equal(attempt.counted, 0);
    assert.match(attempt.fail_tech, tech);
    assert.ok(attempt.fail_plain);
    assert.doesNotMatch(attempt.fail_plain, /bwrap|bubblewrap|sandbox|\//i);
    assert.match(w.logs(), plain);
    assert.equal(runs, 0);
    assert.deepEqual(calls(), []);
    assert.deepEqual(all(w.db, 'SELECT * FROM model_runs'), []);
    assert.equal(existsSync(w.worktree), false, 'the worktree was cleaned up');
  });
}

// ---------- with a real sandbox ----------

const here = sandboxStatus();
const real = { skip: !here.sandboxed && `bwrap cannot start a sandbox here: ${here.tech}` };

test('in a real sandbox a build commits, and cannot change the git files, plant owner settings or read the token', real, async (t) => {
  const home = claudeHome(t, false);
  const login = join(home, '.claude');
  let out = '';
  // Takes the place of Claude Code, so that the run gets its sign-in, and tries what a run must not be able to do.
  const adapter: ProviderAdapter = {
    ...fakeAdapter, kind: 'claude-code',
    run: async (r) => {
      const script = `
        const fs = require('node:fs'), { join } = require('node:path');
        const [clone, login, token] = process.argv.slice(1);
        const tries = (f) => { try { f(); return true; } catch { return false; } };
        const add = (path) => tries(() => fs.appendFileSync(path, 'x'));
        const closed = [join(clone, 'config'), join(clone, 'hooks/pre-commit'), '.git', join(clone, 'worktrees/N-1-a1/commondir'), join(clone, 'worktrees/N-1-a1/gitdir')].map(add);
        const signIn = [join(login, '.credentials.json'), join(login, 'settings.json'), login + '.json'].map(add);
        const token_ = tries(() => { if (!fs.readFileSync(token, 'utf8').startsWith('vmr_')) throw 0; });
        fs.writeFileSync('built.txt', 'built');
        const git = (...a) => require('node:child_process').execFileSync('git', a);
        git('add', 'built.txt'); git('commit', '-q', '-m', 'Add built.txt');
        console.log(JSON.stringify({ closed, signIn, token: token_ }));`;
      const child = r.spawn(process.execPath, ['-e', script, w.clone, login, w.token], { cwd: r.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk) => { out += chunk; });
      const code = await new Promise((done) => child.on('close', done));
      return { state: code === 0 ? 'ok' : 'error', text: out, usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0 };
    },
  };
  const w = await world(t, { adapter, sandbox: { home } });
  assert.equal(await w.runner.runOnce(), true);
  assert.equal(JSON.parse(one<any>(w.db, 'SELECT result FROM jobs').result).outcome, 'ok', out);
  assert.deepEqual(JSON.parse(out), { closed: [false, false, false, false, false], signIn: [true, true, true], token: false });
  assert.equal(sh(w.worktree, 'log', '-1', '--format=%s'), 'Add built.txt');
  assert.equal(existsSync(join(login, 'settings.json')), false, 'what it wrote there was its own');
  assert.equal(readFileSync(join(login, '.credentials.json'), 'utf8'), '{"fake":"sign-in"}x', 'a renewed sign-in is kept');
  assert.doesNotMatch(readFileSync(join(home, '.claude.json'), 'utf8'), /x$/);
});
