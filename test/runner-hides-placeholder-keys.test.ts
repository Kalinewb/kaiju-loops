// A placeholder such as 'ollama', given as a key to a local server, stays readable: a _KEY or _TOKEN value of this
// machine's Claude settings is a secret only from 8 characters. A passphrase, the variables of a run and a job's own key
// are hidden as before. Every value here is made up. A fake Spawner runs a small Node program: no Claude Code and no network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, Spawner } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import type { SeedOptions } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const PLACEHOLDER = 'ollama';
const PLACEHOLDERS = { ANTHROPIC_AUTH_TOKEN: PLACEHOLDER, ANTHROPIC_API_KEY: PLACEHOLDER };
const SEVEN = 'zq7-mad';
const EIGHT = 'zq8-made';
const SIX = 'zq6-md';

/** Takes every Claude variable of this process away, sets `values`, and puts everything back when the test ends. Once a test. */
function machine(t: TestContext, values: Record<string, string>): void {
  const theirs = () => Object.keys(process.env).filter((name) => /^(ANTHROPIC|CLAUDE)_/.test(name));
  const before = theirs().map((name) => [name, process.env[name]!] as const);
  t.after(() => {
    for (const name of theirs()) delete process.env[name];
    for (const [name, value] of before) process.env[name] = value;
  });
  for (const name of theirs()) delete process.env[name];
  Object.assign(process.env, values);
}

async function runWith(t: TestContext, script: string, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'placeholder-keys-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const log: string[] = [];
  const environments: NodeJS.ProcessEnv[] = [];
  const spawner: Spawner = (_command, _args, options) => {
    environments.push(options.env!);
    return spawn(process.execPath, ['-e', script], options);
  };
  const result = await createClaudeCodeAdapter({ graceMs: 200 }).run({
    runId: 'run-1', cwd, system: '', prompt: 'Add the button.', model: 'sonnet', effort: 'high',
    access: { mode: 'write', writable: [cwd], tools: ['read', 'edit', 'shell'], network: false },
    budget: { maxSeconds: 30 }, env, spawn: spawner, signal: new AbortController().signal, log: (c) => log.push(c),
  });
  return { result, log: log.join(''), env: environments[0]! };
}

const answer = (text: string, isError = false) =>
  `console.log(${JSON.stringify(text)}); console.log(${JSON.stringify(JSON.stringify({ type: 'result', is_error: isError, result: text }))});`;
/** A run that ends without an answer: what it wrote to the error output is its result. */
const silent = (text: string) => `console.error(${JSON.stringify(text)}); process.exitCode = 1;`;

test('a placeholder key stays readable in the log and the result, and the run gets it unchanged', async (t) => {
  machine(t, PLACEHOLDERS);
  const said = `the server is ${PLACEHOLDER}`;
  for (const script of [answer(said), answer(said, true), silent(said)]) {
    const run = await runWith(t, script);
    assert.equal(run.result.text, said);
    assert.ok(run.log.includes(said));
    for (const [name, value] of Object.entries(PLACEHOLDERS)) assert.equal(run.env[name], value, name);
  }
});

test('a key or token of 7 characters stays readable, and one of 8 is hidden', async (t) => {
  machine(t, { ANTHROPIC_API_KEY: SEVEN, ANTHROPIC_AUTH_TOKEN: EIGHT });
  const said = `seven ${SEVEN} eight ${EIGHT}`;
  for (const script of [answer(said), answer(said, true), silent(said)]) {
    const run = await runWith(t, script);
    assert.equal(run.result.text, `seven ${SEVEN} eight ***`);
    assert.ok(run.log.includes(SEVEN));
    assert.ok(!run.log.includes(EIGHT));
  }
});

test('a passphrase of 6 characters is still hidden', async (t) => {
  machine(t, { CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: SIX });
  const run = await runWith(t, answer(`it is ${SIX}`));
  assert.equal(run.result.text, 'it is ***');
  assert.ok(!run.log.includes(SIX));
});

test('a variable of the run with 6 characters is hidden, also when the machine holds the same word', async (t) => {
  machine(t, PLACEHOLDERS);
  const run = await runWith(t, answer(`it is ${PLACEHOLDER}`), { MADE_UP_KEY: PLACEHOLDER });
  assert.equal(run.result.text, 'it is ***');
  assert.ok(!run.log.includes(PLACEHOLDER));
});

// Through a real runner and server.

async function world(t: TestContext, adapter: ProviderAdapter, seed: SeedOptions = {}, jobKey?: string) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** With `jobKey`, every claimed job comes with that key, as a job of a connected provider does. */
  const net: typeof fetch = async (input, init) => {
    const reply = await fetch(input, init);
    if (!jobKey || !String(input).endsWith('/api/runner/claim') || reply.status !== 200) return reply;
    const claimed = await reply.json() as { job: object | null };
    return Response.json({ ...claimed, job: claimed.job && { ...claimed.job, connection: { api_key: jobKey } } });
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.', ...seed });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  /** Every row of every table of the server's database, and every log file, as text. */
  const stored = () => {
    const tables = all<{ name: string }>(s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    const root = join(s.dir, 'logs');
    const logs = existsSync(root) ? readdirSync(root).flatMap((id) => readdirSync(join(root, id)).map((f) => readFileSync(join(root, id, f), 'utf8'))) : [];
    return [...tables.map((table) => JSON.stringify(all(s.db, `SELECT * FROM "${table.name}"`))), ...logs].join('\n');
  };
  return { runner, stored };
}

test('a tests job whose command prints the placeholder keeps it', async (t) => {
  machine(t, PLACEHOLDERS);
  // The command holds the word in two parts, so only what it prints has it whole.
  const cmd = `printf 'served by %s%s\\n' oll ama; exit 1`;
  const w = await world(t, fakeAdapter, { checks: [{ cmd, expect: 'exit0' }] });
  assert.equal(await w.runner.runOnce(), true);
  assert.equal(await w.runner.runOnce(), true);
  assert.match(w.stored(), /served by ollama/);
  assert.doesNotMatch(w.stored(), /served by \*\*\*/);
});

test("in a job's error, 7 characters stay readable and 8 are hidden", async (t) => {
  machine(t, { ANTHROPIC_API_KEY: SEVEN, ANTHROPIC_AUTH_TOKEN: EIGHT });
  const w = await world(t, { ...fakeAdapter, async run() { throw new Error(`refused ${SEVEN} and ${EIGHT}`); } });
  assert.equal(await w.runner.runOnce(), true);
  assert.match(w.stored(), /runner error: refused zq7-mad and \*\*\*/);
  assert.ok(!w.stored().includes(EIGHT));
});

test("a job's own key of 6 characters is hidden, also when the machine holds the same word", async (t) => {
  machine(t, PLACEHOLDERS);
  const w = await world(t, { ...fakeAdapter, async run() { throw new Error(`refused the key ${PLACEHOLDER}`); } }, {}, PLACEHOLDER);
  assert.equal(await w.runner.runOnce(), true);
  assert.match(w.stored(), /runner error: refused the key \*\*\*/);
  assert.ok(!w.stored().includes(PLACEHOLDER));
});
