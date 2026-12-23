// A proxy password, the values of the owner's own request headers and the client key's passphrase are passed to a run
// unchanged, and are in nothing that is written down: the job's log, events, result and error, and the version check.
// Every value here is made up. A fake Spawner runs a small Node program: no Claude Code and no network.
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
import { machineSecrets, registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult, RoleRun, Spawner } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { addressSecrets, hiddenForms, proxySecrets, redact, redactDeep } from '../runner/process.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import type { SeedOptions } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const PROXY_NAMES = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];

const PASSWORD = 'made-up-pa"ss-word';
const PROXY = `http://proxyname:${PASSWORD}@proxy.invalid:3128`;
const PASSPHRASE = 'made-up-"pass"-phrase';
const BEARER = 'made-up-bearer-token';
const TEAM = 'made-up-team-value';
const HEADERS = `Authorization: Bearer ${BEARER}\nX-Made-Team: ${TEAM}\nX-Made-Tier: gold`;

const ANSWER = `console.log(JSON.stringify({ type: 'result', is_error: false, result: 'done' }));`;

const json = (value: string) => JSON.stringify(value).slice(1, -1);
const base64 = (text: string) => Buffer.from(text).toString('base64');

function none(text: string, values: string[], where: string): void {
  for (const value of values) {
    assert.ok(!text.includes(value), `${value} is in ${where}`);
    assert.ok(!text.includes(json(value)), `${value}, as JSON writes it, is in ${where}`);
  }
}

/**
 * Takes every proxy and Claude variable of this process away, sets `values`, and puts everything back when the test ends.
 * Call it once in a test.
 */
function machine(t: TestContext, values: Record<string, string> = {}): void {
  const theirs = () => Object.keys(process.env).filter((name) => PROXY_NAMES.includes(name) || /^(ANTHROPIC|CLAUDE)_/.test(name));
  const before = theirs().map((name) => [name, process.env[name]!] as const);
  t.after(() => {
    for (const name of theirs()) delete process.env[name];
    for (const [name, value] of before) process.env[name] = value;
  });
  for (const name of theirs()) delete process.env[name];
  Object.assign(process.env, values);
}

async function runWith(t: TestContext, script: string) {
  const root = mkdtempSync(join(tmpdir(), 'connection-secrets-'));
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
    budget: { maxSeconds: 30 }, env: {}, spawn: spawner, signal: new AbortController().signal, log: (c) => log.push(c),
  });
  return { result, log: log.join(''), env: environments[0]! };
}

async function checkWith(script: string): Promise<string> {
  const spawner: Spawner = (_command, _args, options) => spawn(process.execPath, ['-e', script], options);
  return (await createClaudeCodeAdapter({ spawn: spawner, graceMs: 200 }).check({})).tech;
}

/** A program that says these variables on one line, as they are and as JSON, and answers with the same. */
const says = (names: string[]) => `const values = ${JSON.stringify(names)}.map((n) => process.env[n]);
const said = values.join(' ').replaceAll('\\n', ' | ') + ' ' + JSON.stringify(values);
console.log(said);
console.log(JSON.stringify(process.env));
console.log(JSON.stringify({ type: 'result', is_error: false, result: said }));`;

test('a run that prints its environment shows none of the three, in the log, the result and the version check', async (t) => {
  const set = { HTTPS_PROXY: PROXY, ANTHROPIC_CUSTOM_HEADERS: HEADERS, CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: PASSPHRASE };
  machine(t, set);
  const names = Object.keys(set);
  const secrets = [PASSWORD, encodeURIComponent(PASSWORD), base64(`proxyname:${PASSWORD}`), BEARER, TEAM, PASSPHRASE];

  const run = await runWith(t, says(names));
  assert.equal(run.result.state, 'ok');
  none(run.log, secrets, 'the log');
  none(run.result.text, secrets, "the result's text");
  assert.match(run.result.text, /proxyname/);

  // The run itself gets all three as they are.
  for (const [name, value] of Object.entries(set)) assert.equal(run.env[name], value, name);

  const said = `const said = ${JSON.stringify(names)}.map((n) => process.env[n]).join(' ').replaceAll('\\n', ' | ') + ' ' + JSON.stringify(process.env);`;
  const fine = await checkWith(`${said} console.log(said);`);
  const failed = await checkWith(`${said} console.error(said); process.exitCode = 1;`);
  for (const [tech, where] of [[fine, 'the version check'], [failed, 'the failed version check']] as const) {
    none(tech, secrets, where);
    assert.match(tech, /proxyname/, where);
  }
});

test("a proxy password is hidden as written, decoded and in the header's base64, and the name and host stay", async (t) => {
  const written = 'made%40up-proxy-secret';
  const decoded = 'made@up-proxy-secret';
  const header = base64(`proxyname:${decoded}`);
  machine(t);
  for (const name of ['HTTPS_PROXY', 'https_proxy']) {
    for (const address of [`http://proxyname:${written}@proxy.invalid:3128`, `proxyname:${written}@proxy.invalid:3128`]) {
      for (const other of ['HTTPS_PROXY', 'https_proxy']) delete process.env[other];
      process.env[name] = address;
      const run = await runWith(t, `console.log(process.env.${name}); console.log('${decoded} Proxy-Authorization: Basic ${header}'); ${ANSWER}`);
      none(run.log, [written, decoded, header], `the log with ${name}=${address}`);
      assert.match(run.log, /proxyname:\*\*\*@proxy\.invalid:3128/);
      assert.match(run.log, /\*\*\* Proxy-Authorization: Basic \*\*\*/);
      assert.equal(run.env[name], address);
    }
  }
});

test("both values of the owner's headers and the bearer token alone are hidden, and the names stay", async (t) => {
  machine(t, { ANTHROPIC_CUSTOM_HEADERS: HEADERS.replaceAll('\n', '\r\n') });
  const run = await runWith(t, `console.log(process.env.ANTHROPIC_CUSTOM_HEADERS); console.log('token alone: ${BEARER}'); ${ANSWER}`);
  none(run.log, [BEARER, TEAM, `Bearer ${BEARER}`], 'the log');
  assert.match(run.log, /Authorization: \*\*\*/);
  assert.match(run.log, /token alone: \*\*\*/);
  assert.match(run.log, /X-Made-Team: \*\*\*/);
  // A value of 4 characters is left alone.
  assert.match(run.log, /X-Made-Tier: gold/);
});

test("a password in the address of one of Claude Code's variables is hidden", async (t) => {
  const address = 'https://gatename:made-up-gateway-password@gateway.invalid/v1';
  machine(t, { ANTHROPIC_BASE_URL: address });
  const run = await runWith(t, `console.log(process.env.ANTHROPIC_BASE_URL); ${ANSWER}`);
  none(run.log, ['made-up-gateway-password'], 'the log');
  assert.match(run.log, /https:\/\/gatename:\*\*\*@gateway\.invalid\/v1/);
});

test('a short password is hidden inside the address only, so a result that holds the same word is unchanged', async (t) => {
  machine(t, { HTTPS_PROXY: 'http://proxyname:done@proxy.invalid:3128' });
  const run = await runWith(t, `console.log('connecting to ' + process.env.HTTPS_PROXY);
console.log('Proxy-Authorization: Basic ${base64('proxyname:done')}');
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'all done', structured_output: { outcome: 'done' } }));`);
  assert.ok(!run.log.includes(':done@'));
  assert.ok(!run.log.includes(base64('proxyname:done')));
  assert.match(run.log, /connecting to http:\/\/proxyname\*\*\*proxy\.invalid:3128/);
  assert.equal(run.result.text, 'all done');
  assert.deepEqual(run.result.structured, { outcome: 'done' });

  const result = { outcome: 'done', detail: 'The work is done.', files_changed: ['done.txt'] };
  assert.deepEqual(redactDeep(result, hiddenForms(machineSecrets())), result);
});

test('without these variables, with a proxy that has no password and with an unreadable address, a log is unchanged', async (t) => {
  const line = 'proxyname made-up-unreadable-password gold done';
  const addresses = [
    undefined, 'http://proxy.invalid:3128', 'http://proxyname@proxy.invalid:3128', 'http://proxyname:@proxy.invalid:3128',
    'http://proxyname:made-up-unreadable-password@proxy.invalid:notaport', 'http://[made-up', '%%%', '',
  ];
  machine(t);
  for (const address of addresses) {
    if (address === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = address;
    assert.deepEqual(proxySecrets(), [], String(address));
    const script = `console.log(${JSON.stringify(`${line} ${address}`)}); ${ANSWER}`;
    const run = await runWith(t, script);
    assert.equal(run.log, `${line} ${address}\n${JSON.stringify({ type: 'result', is_error: false, result: 'done' })}\n`);
  }
  // A password that is not valid percent-encoding is hidden as it is written, and nothing is thrown.
  const odd = addressSecrets('http://proxyname:made-up-%zz-password@proxy.invalid');
  assert.equal(redact('it is made-up-%zz-password', odd), 'it is ***');
});

// Through a real runner and server.

async function world(t: TestContext, adapter: ProviderAdapter, seed: SeedOptions = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: { path: string; body: string }[] = [];
  const net: typeof fetch = async (input, init) => {
    calls.push({ path: new URL(String(input)).pathname.replace('/api/runner/', ''), body: typeof init?.body === 'string' ? init.body : '' });
    return fetch(input, init);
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
  const logs = () => {
    const root = join(s.dir, 'logs');
    return existsSync(root) ? readdirSync(root).flatMap((id) => readdirSync(join(root, id)).map((f) => readFileSync(join(root, id, f), 'utf8'))).join('\n') : '';
  };
  /** Every row of every table of the server's database, and every log file, as text. */
  const stored = () => {
    const tables = all<{ name: string }>(s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    return [...tables.map((table) => JSON.stringify(all(s.db, `SELECT * FROM "${table.name}"`))), logs()].join('\n');
  };
  const sent = (end: string) => calls.filter((c) => c.path.endsWith(end)).map((c) => c.body).join('\n');
  return { runner, logs, stored, sent };
}

const RUNNER_PASSWORD = 'made-up-runner-proxy-password';
const RUNNER_PROXY = `http://proxyname:${RUNNER_PASSWORD}@proxy.invalid:3128`;

test('through a real runner and server, a proxy password is in no table and no log file', async (t) => {
  machine(t, { HTTPS_PROXY: RUNNER_PROXY });
  const w = await world(t, {
    ...fakeAdapter,
    // The model's name goes to the server in an event.
    models: () => [{ id: `model-for-${RUNNER_PASSWORD}-only`, tier: 'standard', label: 'Made up', efforts: [] }] as unknown as ReturnType<ProviderAdapter['models']>,
    async run(run): Promise<RoleResult> {
      run.log(`the proxy is http://proxyname:${RUNNER_PASSWORD.slice(0, 11)}`);
      run.log(`${RUNNER_PASSWORD.slice(11)}@proxy.invalid:3128 and it refused\n`);
      return { state: 'error', text: `Refused by ${RUNNER_PROXY} at once`, usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
    },
  });
  assert.equal(await w.runner.runOnce(), true);
  none(w.stored(), [RUNNER_PASSWORD], 'a table or a log file');
  none(w.sent('/log') + w.sent('/events') + w.sent('/finish'), [RUNNER_PASSWORD], 'what was sent');
  assert.match(w.logs(), /the proxy is http:\/\/proxyname:\*\*\*@proxy\.invalid:3128 and it refused/);
  assert.match(w.sent('/events'), /model-for-\*\*\*-only/);
  assert.match(w.sent('/finish'), /Refused by http:\/\/proxyname:\*\*\*@proxy\.invalid:3128 at once/);
});

test('a job that throws with a proxy password in its error stores and logs none of it', async (t) => {
  machine(t, { HTTPS_PROXY: RUNNER_PROXY });
  const w = await world(t, { ...fakeAdapter, async run() { throw new Error(`Could not connect through ${RUNNER_PROXY}`); } });
  assert.equal(await w.runner.runOnce(), true);
  none(w.stored() + w.sent('/finish'), [RUNNER_PASSWORD], 'a table, a log file or the report');
  assert.match(w.logs(), /runner error: Could not connect through http:\/\/proxyname:\*\*\*@proxy\.invalid:3128/);
});

test('a checks job that prints a proxy address stores none of its password', async (t) => {
  machine(t, { HTTPS_PROXY: RUNNER_PROXY });
  // The command holds the password in two parts, so only what it prints has it whole.
  const cmd = `printf 'proxy http://proxyname:%s%s@proxy.invalid\\n' ${RUNNER_PASSWORD.slice(0, 11)} ${RUNNER_PASSWORD.slice(11)}; exit 1`;
  const w = await world(t, fakeAdapter, { checks: [{ cmd, expect: 'exit0' }] });
  assert.equal(await w.runner.runOnce(), true);
  assert.equal(await w.runner.runOnce(), true);
  assert.match(w.stored(), /proxy http:\/\/proxyname:\*\*\*@proxy\.invalid/);
  none(w.stored(), [RUNNER_PASSWORD], 'a table or a log file');
});

test('the message of a provider check that throws is hidden before it is sent', async (t) => {
  machine(t, { HTTPS_PROXY: RUNNER_PROXY });
  const w = await world(t, { ...fakeAdapter, async check() { throw new Error(`No answer through ${RUNNER_PROXY}`); } });
  await w.runner.connect();
  none(w.sent('hello') + w.stored(), [RUNNER_PASSWORD], 'what was sent or stored');
  assert.match(w.sent('hello'), /No answer through http:\/\/proxyname:\*\*\*@proxy\.invalid:3128/);
});
