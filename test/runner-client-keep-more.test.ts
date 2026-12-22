// A report is work done and paid for: a server that fails, turns the runner away or drops its reply must not lose it,
// and one report the server always fails on must not hold up other jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError, RunnerClient, Unreachable } from '../runner/client.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

const DAY = 24 * 60 * 60 * 1000;

/** A server that answers each call with what `answer` picks (a status, or a reply that breaks off), and a clock. */
function world(t: { after(fn: () => void): void }) {
  const dir = tempDir('vibmngr-keep-more-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked: string[] = [];
  const taken: string[] = [];
  const st: { answer: (path: string) => number | 'broken reply'; time: number } = { answer: () => 200, time: 1_000_000 };
  const fetchFn: typeof fetch = async (input, init) => {
    const path = String(input).replace('http://server/api/runner/', '').replace('jobs/', '').split('?')[0]!;
    const call = `${init?.method} ${path}`;
    asked.push(call);
    const status = st.answer(path);
    if (status === 'broken reply') return new Response(new ReadableStream({ start: (c) => c.error(new Error('connection reset')) }), { status: 200 });
    if (status === 200) taken.push(call);
    return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: 'Plain words.' }), { status });
  };
  const client = new RunnerClient({ baseUrl: 'http://server', token: 'test-token', spoolDir: dir, fetch: fetchFn, timeoutMs: 1000, now: () => st.time });
  /** The reports waiting for one job, in the order they will be sent. */
  const waiting = (job: string) => (existsSync(join(dir, `${job}.jsonl`)) ? readFileSync(join(dir, `${job}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { op: string }).op) : []);
  return { asked, taken, st, client, waiting };
}
/** One job's calls, in the order they were made. Order is promised within a job, not between jobs. */
const of = (calls: string[], job: string) => calls.filter((c) => c.includes(` ${job}/`));
const ev = (text: string): RunnerEvent => ({ id: crypto.randomUUID(), kind: 'progress', data: { text } });

const reports: [string, string, (c: RunnerClient) => Promise<unknown>][] = [
  ['events', 'POST j1/events', (c) => c.events('j1', [ev('x')])],
  ['log', 'PUT j1/log', (c) => c.log('j1', 0, 'text\n')],
  ['finish', 'POST j1/finish', (c) => c.finish('j1', { result: { outcome: 'passed' } })],
];

/** Fills the spool with three reports for one job and one for another, while the server is not ready. */
async function fill(w: ReturnType<typeof world>) {
  w.st.answer = () => 503;
  await w.client.events('j1', [ev('a')]);
  await w.client.log('j1', 0, 'private log text');
  await w.client.finish('j1', { result: { outcome: 'passed' } });
  await w.client.events('j2', [ev('b')]);
  assert.equal(w.client.pending(), 4);
  w.asked.length = 0;
  w.taken.length = 0;
}

for (const [op, call, report] of reports) {
  for (const status of [401, 403, 429, 408, 500]) {
    test(`a live ${op} report answered ${status} does not throw, is kept, and is sent once the server accepts again`, async (t) => {
      const w = world(t);
      w.st.answer = () => status;
      await report(w.client);
      assert.deepEqual(w.asked, [call]);
      assert.deepEqual(w.waiting('j1'), [op]);

      w.st.answer = () => 200;
      assert.equal(await w.client.flush(), true);
      assert.deepEqual(w.taken, [call]);
      assert.equal(w.client.pending(), 0);
    });
  }
  for (const status of [400, 404]) {
    test(`a live ${op} report answered ${status} throws and is not kept`, async (t) => {
      const w = world(t);
      w.st.answer = () => status;
      await assert.rejects(report(w.client), (e: unknown) => e instanceof ApiError && e.status === status);
      assert.equal(w.client.pending(), 0);
    });
  }
  test(`a live ${op} report whose reply breaks off is kept`, async (t) => {
    const w = world(t);
    w.st.answer = () => 'broken reply';
    await report(w.client);
    assert.deepEqual(w.waiting('j1'), [op]);
  });
}

test('a reply that breaks off counts as an unreachable server, and calls that are not reports are never kept', async (t) => {
  const w = world(t);
  w.st.answer = () => 'broken reply';
  await assert.rejects(w.client.heartbeat([]), Unreachable);
  w.st.answer = () => 500;
  await assert.rejects(w.client.heartbeat([]), (e: unknown) => e instanceof ApiError && e.status === 500);
  assert.equal(w.client.pending(), 0);
});

for (const status of [500, 408]) {
  test(`a flush in which one report answers ${status} keeps that job in order and still sends the other jobs`, async (t) => {
    const w = world(t);
    await fill(w);
    w.st.answer = (path) => (path === 'j1/log' ? status : 200);
    assert.equal(await w.client.flush(), false);
    assert.deepEqual(of(w.asked, 'j1'), ['POST j1/events', 'PUT j1/log'], 'nothing of that job behind the failing report is tried');
    assert.deepEqual(of(w.taken, 'j2'), ['POST j2/events']);
    assert.deepEqual(w.waiting('j1'), ['log', 'finish']);
    assert.deepEqual(w.waiting('j2'), []);

    w.st.answer = () => 200;
    assert.equal(await w.client.flush(), true);
    assert.deepEqual(of(w.taken, 'j1'), ['POST j1/events', 'PUT j1/log', 'POST j1/finish']);
    assert.equal(w.client.pending(), 0);
  });
}

test('while one job is held up by a failing report, another job sends at once and the held job waits behind its own reports', async (t) => {
  const w = world(t);
  await fill(w);
  w.st.answer = (path) => (path === 'j1/log' ? 500 : 200);
  await w.client.events('j3', [ev('c')]);
  assert.deepEqual(of(w.taken, 'j3'), ['POST j3/events']);
  assert.deepEqual(w.waiting('j3'), []);

  w.asked.length = 0;
  await w.client.events('j1', [ev('d')]);
  assert.deepEqual(of(w.asked, 'j1'), ['PUT j1/log'], 'the new report is not tried ahead of the failing one');
  assert.deepEqual(w.waiting('j1'), ['log', 'finish', 'events']);

  w.st.answer = () => 200;
  w.taken.length = 0;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(of(w.taken, 'j1'), ['PUT j1/log', 'POST j1/finish', 'POST j1/events']);
});

test('when the server takes nothing now, another job waits too, although a failing report came first', async (t) => {
  const w = world(t);
  await fill(w);
  w.st.answer = (path) => (path === 'j1/events' ? 200 : path === 'j1/log' ? 500 : 429);
  await w.client.events('j3', [ev('c')]);
  assert.deepEqual(w.asked, ['POST j1/events', 'PUT j1/log', 'POST j2/events'], 'the failing report is passed, then the flush stops');
  assert.deepEqual(of(w.asked, 'j3'), []);
  assert.deepEqual(w.waiting('j3'), ['events']);
});

test('a report the server has failed on for 24 hours is dropped, said once without its text, and the rest of its job is sent', async (t) => {
  const w = world(t);
  const said = t.mock.method(console, 'error', () => {});
  await fill(w);
  // Days of the server being away, or turning the runner away, do not count against a report.
  w.st.time += 3 * DAY;
  w.st.answer = (path) => (path === 'j1/log' ? 500 : 200);
  assert.equal(await w.client.flush(), false);
  w.st.time += DAY - 1;
  assert.equal(await w.client.flush(), false);
  assert.deepEqual(w.waiting('j1'), ['log', 'finish']);
  assert.equal(said.mock.callCount(), 0);

  w.st.time += 2;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(of(w.taken, 'j1'), ['POST j1/events', 'POST j1/finish']);
  assert.equal(w.client.pending(), 0);
  assert.equal(await w.client.flush(), true);
  assert.equal(said.mock.callCount(), 1);
  const line = said.mock.calls[0]!.arguments.join(' ');
  assert.match(line, /\blog report\b/);
  assert.match(line, /\bj1\b/);
  assert.doesNotMatch(line, /private log text|Plain words/);
});

test('the 24 hours start at the first failure of a live report, and a later report of that job is then sent', async (t) => {
  const w = world(t);
  const said = t.mock.method(console, 'error', () => {});
  w.st.answer = (path) => (path === 'j1/log' ? 500 : 200);
  await w.client.log('j1', 0, 'text\n');
  w.st.time += DAY + 1;
  await w.client.finish('j1', { result: { outcome: 'passed' } });
  assert.deepEqual(w.taken, ['POST j1/finish']);
  assert.equal(w.client.pending(), 0);
  assert.equal(said.mock.callCount(), 1);
});
