// A web page, or anything else that is not an answer of VibMngr, comes back with 200 (a Wi-Fi sign-in page, a proxy's
// page, another web service). The server heard nothing, so no report may count as delivered: it is kept and sent again,
// as when the server is away.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError, NotAnAnswer, RunnerClient, Unreachable } from '../runner/client.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const PAGE = '<html><title>Sign in to the network</title><body>PAGE-TEXT</body></html>';
const page = (status = 200) => new Response(PAGE, { status, headers: { 'content-type': 'text/html' } });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ev = (text: string): RunnerEvent => ({ id: crypto.randomUUID(), kind: 'progress', data: { text } });

/**
 * A server behind a network that may answer in its place: while `inTheWay` gives an answer, nothing reaches the server.
 * `taken` is what did reach it, in order, and `log` is the job's log as the server holds it.
 */
function network() {
  const st: { inTheWay?: (path: string) => Response | undefined; log: string } = { log: '' };
  const taken: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/runner/', '');
    const instead = st.inTheWay?.(path);
    if (instead) return instead;
    if (path.endsWith('/log')) {
      const offset = Number(url.searchParams.get('offset'));
      const size = Buffer.byteLength(st.log);
      if (offset > size) return json(409, { error: 'There is a gap in the log.', code: 'runner_log_gap', size });
      st.log = Buffer.concat([Buffer.from(st.log).subarray(0, offset), Buffer.from(String(init?.body))]).toString();
      taken.push(`${path} ${String(init?.body)}`);
    } else if (path.endsWith('/events')) {
      for (const e of (JSON.parse(String(init?.body)) as { events: RunnerEvent[] }).events) taken.push(`${path} ${(e.data as { text: string }).text}`);
    } else taken.push(path);
    return json(200, { ok: true });
  };
  return { st, taken, fetchFn };
}

function world(baseUrl = 'http://server') {
  const dir = tempDir('vibmngr-page-answer-');
  const net = network();
  const client = new RunnerClient({ baseUrl, token: 'vmr_secret-token-value-0123456789', spoolDir: join(dir, 'spool'), fetch: net.fetchFn, timeoutMs: 1000 });
  const kept = () => readFileSync(join(dir, 'spool', 'j1.jsonl'), 'utf8');
  return { dir, net, client, kept, close: () => rmSync(dir, { recursive: true, force: true }) };
}

const report = async (client: RunnerClient) => {
  await client.events('j1', [ev('one'), ev('two')]);
  await client.log('j1', 0, 'first\n');
  await client.log('j1', 6, 'second\n');
  await client.finish('j1', { result: { outcome: 'passed' } });
};
const ALL = ['jobs/j1/events one', 'jobs/j1/events two', 'jobs/j1/log first\n', 'jobs/j1/log second\n', 'jobs/j1/finish'];

test('with a web page as the answer, what a job reports is kept, and arrives in order, each once, when the server answers', async (t) => {
  const w = world(); t.after(w.close);
  w.net.st.inTheWay = () => page();
  await report(w.client);
  assert.equal(w.client.pending(), 4);
  assert.deepEqual(w.client.unfinished(), ['j1'], 'the result still waits, so the runner goes on naming the job');
  assert.ok(!w.kept().includes('PAGE-TEXT'));
  w.net.st.inTheWay = undefined;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.net.taken, ALL);
  assert.equal(w.net.st.log, 'first\nsecond\n');
  assert.equal(w.client.pending(), 0);
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.net.taken, ALL, 'nothing is sent a second time');
});

test('reports that already wait stay as they are when a flush meets such a page', async (t) => {
  const w = world(); t.after(w.close);
  w.net.st.inTheWay = () => { throw new TypeError('fetch failed'); };
  await report(w.client);
  const before = w.kept();
  w.net.st.inTheWay = () => page();
  assert.equal(await w.client.flush(), false);
  assert.equal(w.kept(), before);
  assert.equal(w.client.pending(), 4);
  w.net.st.inTheWay = undefined;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.net.taken, ALL);
});

test('a page in place of the answer to the note about lost text keeps the piece, and the log gets one note', async (t) => {
  const w = world(); t.after(w.close);
  w.net.st.log = 'start\n';
  // The first try says there is a gap; the note that follows meets a page.
  let puts = 0;
  w.net.st.inTheWay = (path) => (path.endsWith('/log') && ++puts === 2 ? page() : undefined);
  await w.client.log('j1', 100, 'later\n');
  assert.equal(puts, 2);
  assert.equal(w.client.pending(), 1);
  assert.equal(w.net.st.log, 'start\n');
  assert.equal(await w.client.flush(), true);
  assert.equal(w.net.st.log, `start\n${words('log_part_refused').plain}\nlater\n`);
  assert.equal(w.client.pending(), 0);
});

test('an empty answer, null, a list, a text, a number and cut-off JSON count the same as a page', async (t) => {
  const answers: [string, () => Response][] = [
    ['empty', () => new Response('', { status: 200 })],
    ['no content', () => new Response(null, { status: 204 })],
    ['null', () => new Response('null', { status: 200 })],
    ['a list', () => new Response('[{"ok":true}]', { status: 200 })],
    ['a text', () => new Response('"ok"', { status: 200 })],
    ['a number', () => new Response('42', { status: 200 })],
    ['cut-off JSON', () => new Response('{"ok":true,"sto', { status: 200 })],
  ];
  for (const [what, answer] of answers) {
    const w = world(); t.after(w.close);
    w.net.st.inTheWay = answer;
    await w.client.finish('j1', { result: { outcome: 'passed' } });
    assert.equal(w.client.pending(), 1, what);
    await assert.rejects(w.client.heartbeat([]), NotAnAnswer, what);
  }
});

test('an object without the expected fields is no answer: the report is kept', async (t) => {
  const w = world(); t.after(w.close);
  w.net.st.inTheWay = () => json(200, {});
  await w.client.finish('j1', { result: { outcome: 'passed' } });
  assert.equal(w.client.pending(), 1);
  await assert.rejects(w.client.heartbeat([]), NotAnAnswer);
});

test('hello, claim, heartbeat, worktrees and join say something else answered, without the page or a sign-in', async (t) => {
  const address = 'http://someone:pass-w0@rd@server';
  const w = world(address); t.after(w.close);
  w.net.st.inTheWay = () => page();
  const calls: [string, () => Promise<unknown>][] = [
    ['hello', () => w.client.hello({ version: '1', os: 'linux', cores: 1, mem_mb: 1, providers: [], in_flight: [] })],
    ['claim', () => w.client.claim({ free_engineer_slots: 1, free_test_slots: 1 })],
    ['heartbeat', () => w.client.heartbeat([])],
    ['worktrees', () => w.client.worktrees([])],
    ['join', () => RunnerClient.join(address, { code: 'vmj_code', name: 'Laptop' }, w.net.fetchFn)],
  ];
  for (const [what, call] of calls) {
    await assert.rejects(call(), (e: unknown) => {
      assert.ok(e instanceof NotAnAnswer && e instanceof Unreachable, what);
      assert.equal(e.message, 'Something other than VibMngr answered at http://server.', what);
      return true;
    });
  }
});

test('joining through such a page says what to check about the address, and saves no key', async (t) => {
  const home = tempDir('vibmngr-page-join-'); t.after(() => rmSync(home, { recursive: true, force: true }));
  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: 'http://server' }).config, home, tokenFile: join(home, 'token'), fetch: async () => page() };
  await assert.rejects(joinServer(config, 'vmj_code'), { message: words('runner_wrong_address', { address: 'http://server' }).plain });
  assert.equal(existsSync(config.tokenFile), false);
});

test('an error answer with a web page is handled as before', async (t) => {
  const w = world(); t.after(w.close);
  w.net.st.inTheWay = () => page(404);
  const refused = (e: unknown) => e instanceof ApiError && !(e instanceof Unreachable) && e.status === 404 && e.message === 'The server refused the request (404).';
  await assert.rejects(w.client.claim({ free_engineer_slots: 1, free_test_slots: 1 }), refused);
  await assert.rejects(w.client.finish('j1', { error: 'x' }), refused);
  assert.equal(w.client.pending(), 0, 'a report refused for good is not kept');
  w.net.st.inTheWay = () => page(500);
  await assert.rejects(w.client.heartbeat([]), (e: unknown) => e instanceof ApiError && e.status === 500);
  await w.client.finish('j1', { error: 'x' });
  assert.equal(w.client.pending(), 1, 'a report the server failed on is kept');
});

test('a runner whose claims meet such pages says once what to check, says hello again when the server is back, and gets its job', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const calls: string[] = [];
  let pages = 0, helloAtLastPage = -1;
  let inTheWay: string | undefined;
  const count = (p: string) => calls.filter((c) => c === p).length;
  const net: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/runner/', '');
    calls.push(path);
    if (path !== inTheWay) return fetch(input, init);
    if (++pages === 3) { inTheWay = undefined; helloAtLastPage = count('hello'); }
    return page();
  };
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  inTheWay = 'claim';
  runner.begin();
  // 30 seconds at most, looked at every 20 ms.
  for (let i = 0; i < 1500 && !calls.some((c) => c.endsWith('/finish')); i++) await new Promise((r) => setTimeout(r, 20));
  await runner.idle();
  assert.equal(pages, 3);
  assert.equal(helloAtLastPage, 3, 'each page made it say hello before its next claim');
  assert.equal(count('hello'), helloAtLastPage + 1);
  assert.equal(one<{ state: string }>(s.db, "SELECT state FROM jobs WHERE kind='build'").state, 'done');
  // A heartbeat that meets a page is said once more, and the next claim says hello first.
  inTheWay = 'heartbeat';
  await runner.beat();
  const hellos = count('hello');
  for (let i = 0; i < 1500 && count('hello') === hellos; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(count('hello'), hellos + 1);
  const wrong = words('runner_wrong_address', { address: url }).plain;
  assert.deepEqual(logged, [wrong, wrong]);
});
