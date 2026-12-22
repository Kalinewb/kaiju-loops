// A reading run with network on a Linux machine where the sandbox cannot start: it could read the owner's keys and
// sign-ins and send them out, so no process is started for it. A provider that starts no process still does the work.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { Access, ProviderAdapter, Spawner } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { SandboxError, createSandboxSpawner, passThroughSpawner } from '../runner/sandbox.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';
import { makeRemote } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };
const MISSING = { platform: 'linux', available: () => false } as const;
const access = (over: Partial<Access> = {}): Access => ({ mode: 'read', writable: [], tools: ['read'], network: true, ...over });
const PLAIN = /this machine cannot keep private files from it/;
/** What a plain text must not hold: paths, program names and jargon. */
const JARGON = /\/|\\|bwrap|bubblewrap|sandbox|linux|network|claude/i;

function folder(t: TestContext): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-refuse-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** Starts a stand-in command that writes a marker file, and waits for it to end. */
async function writeMarker(spawner: Spawner, marker: string): Promise<void> {
  const child = spawner(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], "started")', marker], { stdio: 'ignore' });
  await new Promise((done, failed) => child.on('error', failed).on('close', done));
}

for (const [what, check, why] of [
  ['there is no sandbox program', MISSING, /bwrap/],
  ['the sandbox program cannot be started', { platform: 'linux', bwrap: '/no/such/bwrap' }, /ENOENT/],
] as const) {
  test(`when ${what}, a reading run with network gets a Spawner that starts nothing and says why in both wordings`, async (t) => {
    const marker = join(folder(t), 'marker');
    const spawner = createSandboxSpawner(access(), check); // making it does not throw
    assert.notEqual(spawner, passThroughSpawner);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => spawner(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], "started")', marker], {}), (error: unknown) => {
        assert.ok(error instanceof SandboxError);
        assert.equal(error.code, 'sandbox_missing');
        assert.match(error.tech, /reading run with network/);
        assert.match(error.tech, why);
        assert.match(error.plain, PLAIN);
        assert.doesNotMatch(error.plain, JARGON);
        assert.ok(error.message.includes(error.tech) && error.message.includes(error.plain));
        return true;
      });
    }
    await new Promise((done) => setTimeout(done, 200)); // time for a process that was started after all
    assert.equal(existsSync(marker), false);
  });
}

test('without a sandbox, the allowed runs still start: no network, allowed by name, or another system', async (t) => {
  const dir = folder(t);
  const allowed: [string, Access, SandboxOptions][] = [
    ['reading without network', access({ network: false }), MISSING],
    ['reading with network, allowed', access(), { ...MISSING, allowUnsandboxed: true }],
    ['writing with network, allowed', access({ mode: 'write', writable: [dir] }), { ...MISSING, allowUnsandboxed: true }],
    ['macOS', access(), { platform: 'darwin' }],
    ['Windows', access(), { platform: 'win32' }],
  ];
  for (const [what, given, options] of allowed) {
    const spawner = createSandboxSpawner(given, options);
    assert.equal(spawner, passThroughSpawner, what);
    const marker = join(dir, what);
    await writeMarker(spawner, marker);
    assert.ok(existsSync(marker), what);
  }
});

test('without a sandbox, a run that changes files is still refused when its Spawner is made', () => {
  for (const network of [false, true]) {
    assert.throws(() => createSandboxSpawner(access({ mode: 'write', network }), MISSING), { name: 'SandboxError', code: 'sandbox_missing' });
  }
});

/** A stand-in for Claude Code: commits a file when it is asked to build. A review leaves a marker, then passes. */
function claudeStandIn(dir: string, marker: string): string {
  const path = join(dir, 'claude');
  writeFileSync(path, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0 (stand-in)'); process.exit(0); }
const { title } = JSON.parse(args[args.indexOf('--json-schema') + 1]);
if (title === 'build') {
  require('node:fs').writeFileSync('built.txt', 'built\\n');
  const git = (...a) => require('node:child_process').execFileSync('git', a);
  git('add', 'built.txt'); git('commit', '-q', '-m', 'Add built.txt');
} else require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started');
const structured_output = title === 'build' ? { summary: 'Done.' } : { pass: true, summary: 'Looks right.', findings: [] };
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', structured_output, total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } }));
`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A server with one task, and a runner that builds and checks it while running without a sandbox is allowed. Then the
 * permission is taken away, so the next job, the review, meets a machine whose sandbox is missing.
 */
async function reviewWithoutSandbox(t: TestContext, adapter: ProviderAdapter, body: string) {
  const s = setup();
  const remote = makeRemote();
  const home = folder(t);
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  // `home` also keeps the owner's real sign-in out of the test.
  const sandbox: SandboxOptions = { ...MISSING, allowUnsandboxed: true, home: folder(t) };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: adapter.kind, adapters: registryOf([adapter]), name: 'Test laptop', sandbox,
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, checks: [{ cmd: 'test -f built.txt', expect: 'exit0' }], body });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    remote.close(); s.close();
  });
  assert.equal(await runner.runOnce(), true); // build
  assert.equal(await runner.runOnce(), true); // checks
  delete sandbox.allowUnsandboxed;
  assert.equal(await runner.runOnce(), true); // review
  const job = one<{ result: string }>(s.db, "SELECT result FROM jobs WHERE kind = 'review'");
  return {
    db: s.db,
    result: JSON.parse(job.result) as { outcome: string; detail?: string; verdict?: { pass: boolean; summary: string } },
    logs: () => readdirSync(join(s.dir, 'logs')).map((id) => readFileSync(join(s.dir, 'logs', id, 'job.log'), 'utf8')).join('\n'),
  };
}

test('on a machine without a sandbox a Claude Code review is not started and ends as a failure of the machine, in both wordings', scripted, async (t) => {
  const dir = folder(t);
  const marker = join(dir, 'reviewed');
  const w = await reviewWithoutSandbox(t, createClaudeCodeAdapter({ command: claudeStandIn(dir, marker) }), 'Add built.txt.');

  assert.equal(w.result.outcome, 'env_failed', JSON.stringify(w.result));
  assert.match(w.result.detail!, PLAIN);
  assert.match(w.result.detail!, /reading run with network unsandboxed.*bubblewrap \(bwrap\) is not available/);
  assert.equal(existsSync(marker), false, 'the command was not started');
  // The built change is kept and reviewed again: the attempt stays open, and the task's story says why in both wordings.
  assert.equal(one<{ outcome: string | null }>(w.db, 'SELECT outcome FROM attempts').outcome, null);
  const moved = one<{ text_tech: string; text_plain: string }>(w.db, "SELECT text_tech, text_plain FROM events WHERE text_code = 'review_retry'");
  assert.match(moved.text_tech, /bwrap/);
  assert.ok(moved.text_plain);
  assert.doesNotMatch(moved.text_plain, JARGON);
  assert.match(w.logs(), PLAIN);
});

test('on a machine without a sandbox a review by a provider that starts no process still returns its verdict', scripted, async (t) => {
  let started = 0;
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    run: (r) => fakeAdapter.run((r.output?.schema as { title?: string }).title === 'review'
      ? { ...r, spawn: (...args) => { started++; return r.spawn(...args); } }
      : r),
  };
  const body = `FAKE-SCRIPT: ${JSON.stringify({ build: { files: [{ path: 'built.txt', content: 'built\n' }], commit: 'Add built.txt' } })}`;
  const w = await reviewWithoutSandbox(t, adapter, body);

  assert.equal(w.result.outcome, 'ok', JSON.stringify(w.result));
  assert.equal(w.result.verdict!.pass, true);
  assert.equal(w.result.verdict!.summary, 'Looks right.');
  assert.equal(started, 0);
});
