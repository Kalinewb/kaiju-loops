// An AI run is shown only its own settings folder, not those of the other runs beside its worktree. A stand-in for bwrap
// writes down how it was called, so this needs no sandbox.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { passThroughSpawner } from '../runner/process.ts';
import { spawnerForRun } from '../runner/run-sandbox.ts';
import { makeRemote } from './helpers/git.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };

/** A runner's folder, a project to make worktrees of, and a stand-in for bwrap. */
async function world(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), '.vibmngr-ownfolder-')));
  const remote = makeRemote();
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const home = new RunnerHome(join(base, 'runner'));
  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const file = join(base, 'calls.jsonl'), bwrap = join(base, 'bwrap');
  writeFileSync(bwrap, `#!${process.execPath}
const { appendFileSync, existsSync } = require('node:fs');
const all = process.argv.slice(2), args = all.slice(0, all.indexOf('--'));
// As the real one does: it does not start when a folder it is told to bind is not there.
const missing = args.filter((a, i) => (args[i - 1] === '--bind' || args[i - 1] === '--ro-bind') && !existsSync(a));
appendFileSync(${JSON.stringify(file)}, JSON.stringify({ args, missing }) + '\\n');
process.exit(missing.length ? 1 : 0);
`);
  chmodSync(bwrap, 0o755);
  const calls = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; missing: string[] }) : []);
  const spawner = async (cwd: string) => (await spawnerForRun({
    cwd, runnerHome: home, access: { mode: 'read', writable: [], tools: ['read'], network: false }, secretFiles: [], signIn: [],
    options: { platform: 'linux', available: () => true, bwrap, home: join(base, 'home'), hidden: [] },
  })).spawn;
  /** Starts a run in the worktree and returns how bwrap was called. */
  const start = async (cwd: string, spawn?: Awaited<ReturnType<typeof spawner>>) => {
    const code = await new Promise((done) => (spawn ?? made)('provider', [], { cwd, stdio: 'ignore' }).on('close', done));
    return { code, ...calls().at(-1)! };
  };
  let made: Awaited<ReturnType<typeof spawner>>;
  const run = async (cwd: string) => { made = await spawner(cwd); return start(cwd); };
  const worktree = async (taskId: string) => (await createWorktree(home, project, taskId, 1)).dir;
  return { base, worktree, spawner, start, run };
}

/** A settings folder as an adapter leaves it beside a worktree. */
function settingsFolder(worktree: string): string {
  const folder = mkdtempSync(join(dirname(worktree), `.some-run-${basename(worktree)}-`));
  writeFileSync(join(folder, 'settings.json'), '{}');
  return folder;
}

test('each of two runs of one project is given its own settings folder and not the other one', scripted, async (t) => {
  const w = await world(t);
  const one = await w.worktree('N-1'), two = await w.worktree('N-2');
  const ofOne = settingsFolder(one), ofTwo = settingsFolder(two);
  for (const [cwd, own, other] of [[one, ofOne, ofTwo], [two, ofTwo, ofOne]] as const) {
    const call = await w.run(cwd);
    assert.equal(call.code, 0);
    assert.ok(call.args.includes(own), 'its own');
    assert.equal(call.args.some((a) => a.startsWith(other)), false, 'not the other run\'s');
  }
});

test('N-1-a1 and N-11-a1 are told apart, and a folder that names no worktree is shown to neither', scripted, async (t) => {
  const w = await world(t);
  const one = await w.worktree('N-1'), eleven = await w.worktree('N-11');
  assert.deepEqual([basename(one), basename(eleven)], ['N-1-a1', 'N-11-a1']);
  const ofOne = settingsFolder(one), ofEleven = settingsFolder(eleven);
  const unnamed = mkdtempSync(join(dirname(one), '.some-run-'));
  const first = (await w.run(one)).args, second = (await w.run(eleven)).args;
  assert.deepEqual([first.includes(ofOne), first.includes(ofEleven), first.includes(unnamed)], [true, false, false]);
  assert.deepEqual([second.includes(ofOne), second.includes(ofEleven), second.includes(unnamed)], [false, true, false]);
});

test('the first run still starts when the other run has removed its folder, and an own entry that is gone is left out', scripted, async (t) => {
  const w = await world(t);
  const one = await w.worktree('N-1'), two = await w.worktree('N-2');
  const own = settingsFolder(one), other = settingsFolder(two);
  const spawn = await w.spawner(one);
  rmSync(other, { recursive: true });
  // Listed with the folder, and not there when looked at.
  const gone = join(dirname(one), `.some-run-${basename(one)}-gone`);
  symlinkSync(join(w.base, 'nothing'), gone);
  const call = await w.start(one, spawn);
  assert.deepEqual(call.missing, []);
  assert.equal(call.code, 0);
  assert.ok(call.args.includes(own));
  assert.equal(call.args.includes(gone), false);
});

test('the folder the Claude adapter makes for a run carries the worktree\'s name, and that run is given it', scripted, async (t) => {
  const w = await world(t);
  const worktree = await w.worktree('N-1');
  const sandboxed = await w.spawner(worktree);
  let folder = '', args: string[] = [];
  let closed: Promise<unknown> | undefined;
  const r: RoleRun = {
    runId: 'r1', cwd: worktree, system: '', prompt: 'Look.', model: 'sonnet', effort: 'low',
    access: { mode: 'read', writable: [], tools: ['read'], network: false }, budget: { maxSeconds: 30 }, env: {},
    signal: new AbortController().signal, log: () => {},
    spawn: (_command, given, options) => {
      folder = dirname(given[given.indexOf('--settings') + 1]!);
      const child = sandboxed('provider', [], { cwd: worktree, stdio: 'ignore' });
      closed = new Promise((done) => child.on('close', done));
      args = child.spawnargs;
      return passThroughSpawner(process.execPath, ['-e', ''], options);
    },
  };
  await createClaudeCodeAdapter().run(r);
  await closed; // The stand-in writes into the test's folder, which is removed when the test ends.
  assert.equal(dirname(folder), dirname(worktree));
  assert.match(basename(folder), /^\.claude-run-N-1-a1-[^-]+$/);
  assert.ok(args.includes(folder));
});
