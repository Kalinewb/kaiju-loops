// A proxy or another web service can refuse a call with a page of its own (404, 405, 400). That is not VibMngr saying no:
// a finished job's report is kept and sent again. Only VibMngr's own refusal, JSON with a text in `error`, or a report
// that is too large (413), drops it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError, RunnerClient } from '../runner/client.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const PAGE = '<html><body>PAGE-TEXT</body></html>';
const DAY = 24 * 60 * 60 * 1000;
const ev = (text: string): RunnerEvent => ({ id: crypto.randomUUID(), kind: 'progress', data: { text } });

/** Bodies that are not VibMngr's refusal. */
const FOREIGN: [string, string][] = [
  ['a web page', PAGE],
  ['an empty text', ''],
  ['a JSON list', '[{"error":"LIST-TEXT"}]'],
  ['an object without error', '{"message":"OTHER-TEXT"}'],
  ['an object whose error is no text', '{"error":{"message":"NESTED-TEXT"}}'],
];
const ANSWERS = [404, 405, 400].flatMap((status) => FOREIGN.map(([what, body]) => ({ what: `${status} with ${what}`, status, body })));

/** A client in front of a server that something else may answer for. `taken` is what reached the server, in order. */
function world(t: TestContext) {
  const dir = tempDir('vibmngr-foreign-refusal-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const st: { instead?: (job: string) => Response | undefined; now: number } = { now: 1_000_000 };
  const taken: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/runner/jobs/', '');
    const instead = st.instead?.(path.split('/')[0]!);
    if (instead) return instead;
    if (path.endsWith('/log')) taken.push(`${path} ${String(init?.body)}`);
    else if (path.endsWith('/events')) {
      for (const e of (JSON.parse(String(init?.body)) as { events: RunnerEvent[] }).events) taken.push(`${path} ${(e.data as { text: string }).text}`);
    } else taken.push(path);
    return Response.json({ ok: true });
  };
  const client = new RunnerClient({ baseUrl: 'http://server', token: 'made-up-token', spoolDir: join(dir, 'spool'), fetch: fetchFn, now: () => st.now });
  return { st, taken, client };
}
const answer = (status: number, body: string) => () => new Response(body, { status });

const report = async (client: RunnerClient, job = 'j1') => {
  await client.events(job, [ev('one'), ev('two')]);
  await client.log(job, 0, 'first\n');
  await client.log(job, 6, 'second\n');
  await client.finish(job, { result: { outcome: 'passed' } });
};
const all = (job: string) => [`${job}/events one`, `${job}/events two`, `${job}/log first\n`, `${job}/log second\n`, `${job}/finish`];

test("a refusal that is not VibMngr's keeps a job's reports, which arrive in order, each once", async (t) => {
  for (const { what, status, body } of ANSWERS) {
    const w = world(t);
    w.st.instead = answer(status, body);
    await report(w.client);
    assert.equal(w.client.pending(), 4, what);
    assert.deepEqual(w.client.unfinished(), ['j1'], what);
    w.st.instead = undefined;
    assert.equal(await w.client.flush(), true, what);
    assert.deepEqual(w.taken, all('j1'), what);
    assert.equal(await w.client.flush(), true, what);
    assert.deepEqual(w.taken, all('j1'), `${what}: nothing is sent a second time`);
  }
});

test('reports that already wait stay when a flush meets such a refusal', async (t) => {
  for (const { what, status, body } of ANSWERS) {
    const w = world(t);
    w.st.instead = () => { throw new TypeError('fetch failed'); };
    await report(w.client);
    w.st.instead = answer(status, body);
    assert.equal(await w.client.flush(), false, what);
    assert.equal(w.client.pending(), 4, what);
    assert.deepEqual(w.client.unfinished(), ['j1'], what);
    w.st.instead = undefined;
    assert.equal(await w.client.flush(), true, what);
    assert.deepEqual(w.taken, all('j1'), what);
  }
});

test("while one job's report is refused like this, another job's reports still arrive", async (t) => {
  const w = world(t);
  w.st.instead = (job) => (job === 'j1' ? new Response(PAGE, { status: 404 }) : undefined);
  await report(w.client, 'j1');
  await report(w.client, 'j2');
  assert.deepEqual(w.taken, all('j2'));
  assert.equal(w.client.pending(), 4);
  assert.deepEqual(w.client.unfinished(), ['j1']);
});

test("VibMngr's own refusal, with or without a code, drops the report and throws at once", async (t) => {
  for (const status of [404, 400]) {
    for (const body of [{ error: 'No.' }, { error: 'No.', code: 'some_code' }]) {
      const w = world(t);
      w.st.instead = () => Response.json(body, { status });
      const what = `${status} ${JSON.stringify(body)}`;
      const refused = (e: unknown) => e instanceof ApiError && e.status === status && e.message === 'No.';
      await assert.rejects(w.client.events('j1', [ev('one')]), refused, what);
      await assert.rejects(w.client.log('j1', 0, 'first\n'), refused, what);
      await assert.rejects(w.client.finish('j1', { error: 'x' }), refused, what);
      assert.equal(w.client.pending(), 0, what);
    }
  }
});

test('a report that is too large is dropped at once, whoever says so', async (t) => {
  const w = world(t);
  w.st.instead = answer(413, PAGE);
  const refused = (e: unknown) => e instanceof ApiError && e.status === 413;
  await assert.rejects(w.client.events('j1', [ev('one')]), refused);
  await assert.rejects(w.client.log('j1', 0, 'first\n'), refused);
  await assert.rejects(w.client.finish('j1', { error: 'x' }), refused);
  assert.equal(w.client.pending(), 0);
});

test('after 24 hours of such refusals the report is dropped, with one line that holds none of the text', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const w = world(t);
  w.st.instead = answer(404, PAGE);
  await w.client.finish('j1', { error: 'REPORT-TEXT' });
  w.st.now += DAY - 1;
  assert.equal(await w.client.flush(), false);
  assert.equal(w.client.pending(), 1);
  assert.deepEqual(logged, []);
  w.st.now += 1;
  assert.equal(await w.client.flush(), true);
  assert.equal(w.client.pending(), 0);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /finish report of job j1/);
  assert.doesNotMatch(logged[0]!, /PAGE-TEXT|REPORT-TEXT/);
});

test("the real server's refusal of another machine's job counts as VibMngr's own", async (t) => {
  const s = setup();
  const remote = makeRemote();
  const dir = tempDir('vibmngr-foreign-refusal-real-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  t.after(async () => {
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(dir, { recursive: true, force: true }); s.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const join1 = await RunnerClient.join(url, { code: createJoinCode(s.db).code, name: 'Test laptop' });
  const join2 = await RunnerClient.join(url, { code: createJoinCode(s.db).code, name: 'Other laptop' });
  const clientOf = (token: string, name: string) => new RunnerClient({ baseUrl: url, token, spoolDir: join(dir, name) });
  const mine = clientOf(join1.token, 'mine');
  const other = clientOf(join2.token, 'other');
  seedProject(s.db, join1.machine_id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  await mine.hello({ version: '1', os: 'linux', cores: 1, mem_mb: 1, providers: [], in_flight: [] });
  const { job } = await mine.claim({ free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(job);
  await assert.rejects(other.finish(job.id, { error: 'made up' }), (e: unknown) => e instanceof ApiError && typeof e.extra.error === 'string');
  assert.equal(other.pending(), 0);
});
