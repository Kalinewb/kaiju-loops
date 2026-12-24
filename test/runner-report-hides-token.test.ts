// What a job sends back to the server hides the runner's own token, and sign-ins in addresses that stand in the error of
// a broken job or a failed provider check. So does what runner/client.ts prints. A real server and runner; the adapter is
// this test's own. The token is the one the test's server made, and the password is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const PASSWORD = 'made-up-password';
const ADDRESS = `https://someone:${PASSWORD}@example.com/x.git`;
const HIDDEN = 'https://someone:***@example.com/x.git';

async function world(t: TestContext, adaptersFor: (token: () => string) => ProviderAdapter[]) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tokenFile = join(home, 'token');
  const token = () => readFileSync(tokenFile, 'utf8').trim();
  const calls: { path: string; body: string; status: number }[] = [];
  const net: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    calls.push({ path: new URL(String(input)).pathname.replace('/api/runner/', ''), body: typeof init?.body === 'string' ? init.body : '', status: res.status });
    return res;
  };
  const adapters = adaptersFor(token);
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile, adapter: adapters[0]!.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf(adapters), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  const sent = (end: string) => calls.filter((c) => c.path.endsWith(end)).map((c) => c.body).join('\n');
  /** Every row of every table of the server's database, and every log file, as text. */
  const stored = () => {
    const tables = all<{ name: string }>(s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    const root = join(s.dir, 'logs');
    // No job may have run, and then there is no folder of logs.
    const logs = !existsSync(root) ? [] : readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), 'utf8'));
    return [...tables.map((table) => JSON.stringify(all(s.db, `SELECT * FROM "${table.name}"`))), ...logs].join('\n');
  };
  const jobState = () => one<{ state: string }>(s.db, 'SELECT state FROM jobs ORDER BY created_at LIMIT 1').state;
  /** No call was refused, and the server still takes this runner's token. */
  const stillSignedIn = async () => {
    await runner.connect();
    assert.equal(calls.at(-1)!.path, 'hello');
    assert.deepEqual(calls.filter((c) => c.status >= 400).map((c) => `${c.path} ${c.status}`), []);
  };
  return { runner, config, home, token, sent, stored, jobState, stillSignedIn };
}

/** An adapter whose run throws an error with this text. */
const breaks = (text: (token: () => string) => string) => (token: () => string): ProviderAdapter[] => [
  { ...fakeAdapter, async run() { throw new Error(text(token)); } },
];

test('a token the adapter writes into the log, an event and the result text arrives in none of the three', async (t) => {
  const w = await world(t, (token) => [{
    ...fakeAdapter,
    // The model's name goes to the server in an event.
    models: () => [{ id: `model-${token()}-end`, tier: 'standard', label: 'Made up', efforts: [] }] as unknown as ReturnType<ProviderAdapter['models']>,
    async run(run): Promise<RoleResult> {
      run.log(`before-log ${token().slice(0, 9)}`);
      run.log(`${token().slice(9)} after-log\n`);
      return { state: 'error', text: `before-text ${token()} after-text`, usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
    },
  }]);
  assert.equal(await w.runner.runOnce(), true);
  for (const [end, expected] of [['/log', 'before-log *** after-log'], ['/events', 'model-***-end'], ['/finish', 'before-text *** after-text']] as const) {
    assert.ok(!w.sent(end).includes(w.token()), `the token was sent to ${end}`);
    assert.ok(w.sent(end).includes(expected), `${expected} was not sent to ${end}`);
  }
  assert.ok(!w.stored().includes(w.token()), 'the token is stored');
  assert.equal(w.jobState(), 'done');
  await w.stillSignedIn();
});

test('a job that breaks with a sign-in in an address reaches the server without the password, and still names the host', async (t) => {
  const w = await world(t, breaks(() => `fatal: unable to access '${ADDRESS}': refused`));
  assert.equal(await w.runner.runOnce(), true);
  assert.ok(!(w.sent('/log') + w.sent('/finish') + w.stored()).includes(PASSWORD));
  assert.equal(JSON.parse(w.sent('/finish')).error, `fatal: unable to access '${HIDDEN}': refused`);
  assert.ok(w.sent('/log').includes(`runner error: fatal: unable to access '${HIDDEN}': refused`));
  assert.equal(w.jobState(), 'failed');
  await w.stillSignedIn();
});

test('a job that breaks with the token in its error, alone or in an address, reaches the server without it', async (t) => {
  const w = await world(t, breaks((token) => `refused ${token()} at https://someone:${token()}@example.com/x.git`));
  assert.equal(await w.runner.runOnce(), true);
  assert.ok(!(w.sent('/log') + w.sent('/finish') + w.stored()).includes(w.token()), 'the token was sent or stored');
  assert.equal(JSON.parse(w.sent('/finish')).error, `refused *** at ${HIDDEN}`);
  assert.equal(w.jobState(), 'failed');
  await w.stillSignedIn();
});

test('a failed provider check, thrown or returned, is reported without the password of an address', async (t) => {
  const w = await world(t, (token) => [
    { ...fakeAdapter, async check() { throw new Error(`No answer from ${ADDRESS} for ${token()}`); } },
    { ...fakeAdapter, kind: 'second', async check() { return { ok: false, tech: `second: no answer from ${ADDRESS}`, plain: 'It did not answer.' }; } },
  ]);
  await w.runner.connect();
  assert.ok(!(w.sent('hello') + w.stored()).includes(PASSWORD));
  assert.ok(!(w.sent('hello') + w.stored()).includes(w.token()), 'the token was sent or stored');
  const techs = (JSON.parse(w.sent('hello')).providers as { tech: string }[]).map((p) => p.tech);
  assert.deepEqual(techs, [`No answer from ${HIDDEN} for ***`, `second: no answer from ${HIDDEN}`]);
  await w.stillSignedIn();
});

test('a line that runner/client.ts prints shows the token hidden', async (t) => {
  const w = await world(t, () => [fakeAdapter]);
  // The runner's folder is named after the token, and the line about its unusable state file names that folder.
  const home = join(w.home, `runner-${w.token()}`);
  mkdirSync(join(home, 'spool'), { recursive: true });
  writeFileSync(join(home, 'spool', 'state.json'), 'not JSON');
  const printed: string[] = [];
  t.mock.method(console, 'error', (line: string) => { printed.push(line); });
  const other = new Runner({ ...w.config, home });
  t.after(() => other.stop());
  await other.client.flush();
  assert.deepEqual(printed, [`Could not use ${join(w.home, 'runner-***', 'spool', 'state.json')}, so it counts as empty.`]);
});
