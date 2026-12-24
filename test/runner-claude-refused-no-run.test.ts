// A Claude Code run that the sandbox refused never started: the adapter passes the sandbox's error on, so no run is
// recorded and the reason is the sandbox's own. Any other failure to start stays Claude Code's.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { RoleRun } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { SandboxError } from '../runner/sandbox.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';
import { makeRemote } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60 * 1000;
// Root may write into a read-only folder, and Windows has no such folders.
const readOnlyFolders = { skip: process.platform === 'win32' || process.getuid?.() === 0 };
const scripted = { skip: process.platform === 'win32' && 'the stand-in is a script run as a program' };
const refusal = () => new SandboxError('sandbox_missing', 'refusing to start it unsandboxed', 'The AI was not started on this machine.');

function folder(t: TestContext): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-no-run-')));
  t.after(() => {
    chmodSync(path, 0o700);
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}

/** A run whose Spawner throws `error` when asked to start Claude Code, after `before` had its way with the folders. */
function refusedRun(t: TestContext, error: Error, before: (root: string) => void = () => {}) {
  const root = folder(t);
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const log: string[] = [];
  let asked = 0;
  const run: RoleRun = {
    runId: 'run-1', cwd, system: '', prompt: 'Review the change.', model: 'sonnet', effort: 'high',
    access: { mode: 'read', writable: [], tools: ['read'], network: true }, budget: { maxSeconds: 30 },
    env: {}, signal: new AbortController().signal, log: (c) => log.push(c),
    spawn: () => { asked++; before(root); throw error; },
  };
  return {
    result: createClaudeCodeAdapter().run(run), root, log: () => log.join(''), asked: () => asked,
    left: () => readdirSync(root).filter((name) => name.startsWith('.claude-run-')),
  };
}

test("a refusal of the sandbox is passed on as it is, and no settings folder is left", async (t) => {
  const error = refusal();
  const out = refusedRun(t, error);
  await assert.rejects(out.result, (e) => e === error);
  assert.equal(out.asked(), 1);
  assert.deepEqual(out.left(), []);
});

test('a settings folder that cannot be removed does not take the place of the refusal', readOnlyFolders, async (t) => {
  const error = refusal();
  const out = refusedRun(t, error, (root) => chmodSync(root, 0o500));
  await assert.rejects(out.result, (e) => e === error);
  const [stayed] = out.left();
  assert.ok(stayed);
  assert.match(out.log(), /could not be removed/);
  assert.ok(out.log().includes(join(out.root, stayed)));
});

test('any other failure to start is still a result that says Claude Code could not be started', async (t) => {
  const out = refusedRun(t, new Error('no place to start it'));
  const result = await out.result;
  assert.equal(result.state, 'env_failed');
  assert.equal(result.text, 'Claude Code could not be started: no place to start it');
  assert.deepEqual(out.left(), []);
});

/** A stand-in for Claude Code: commits a file when it is asked to build, and passes a review. */
function claudeStandIn(dir: string): string {
  const path = join(dir, 'claude');
  writeFileSync(path, `#!${process.execPath}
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
  chmodSync(path, 0o755);
  return path;
}

test('a review the sandbox refused is not recorded as a run, and is recorded once when it can run', scripted, async (t) => {
  const s = setup();
  const remote = makeRemote();
  const home = folder(t);
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const adapter = createClaudeCodeAdapter({ command: claudeStandIn(folder(t)) });
  // `home` also keeps the owner's real sign-in out of the test.
  const sandbox: SandboxOptions = { platform: 'linux', available: () => false, allowUnsandboxed: true, home: folder(t) };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: adapter.kind, adapters: registryOf([adapter]), name: 'Test laptop', sandbox,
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
  const roles = () => all<{ role: string }>(s.db, 'SELECT role FROM model_runs ORDER BY rowid').map((r) => r.role);
  const review = () => JSON.parse(one<{ result: string }>(s.db, "SELECT result FROM jobs WHERE kind = 'review' AND result IS NOT NULL ORDER BY rowid DESC LIMIT 1").result) as { outcome: string; detail?: string };

  assert.equal(await runner.runOnce(), true); // build
  assert.equal(await runner.runOnce(), true); // checks
  delete sandbox.allowUnsandboxed;
  assert.equal(await runner.runOnce(), true); // the refused review

  assert.deepEqual(roles(), ['build']);
  assert.equal(review().outcome, 'env_failed');
  assert.match(review().detail!, /^The AI was not started, because this machine cannot keep private files from it\..*\(refusing to start a reading run with network unsandboxed/);
  assert.doesNotMatch(review().detail!, /Claude Code could not be started/);

  sandbox.allowUnsandboxed = true;
  s.db.exec(`UPDATE attempts SET ended_at = ended_at - ${DAY}; UPDATE jobs SET ended_at = ended_at - ${DAY}`);
  assert.equal(await runner.runOnce(), true); // the review again
  assert.equal(review().outcome, 'ok');
  assert.deepEqual(roles(), ['build', 'review']);
});
