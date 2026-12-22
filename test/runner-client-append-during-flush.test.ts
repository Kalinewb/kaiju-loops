// A report can fail, and be kept, while a flush is still sending that job's earlier reports. The flush must take out of
// the kept file only what it dealt with. The fake server can hold its answer to a chosen call until the test gives it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerClient } from '../runner/client.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

const passed = { result: { outcome: 'passed' as const } };
const event = (name: string): RunnerEvent[] => [{ id: name, kind: 'progress', data: { text: name } }];

/** A server that names each report it takes: the event's text, or `finish`, after the job. */
function world(t: test.TestContext) {
  const home = tempDir('vibmngr-append-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'spool');
  const taken: string[] = [];
  const st: { /** The status for a call that is not held, or null to take it. */ answer: number | null } = { answer: null };
  const holds: { name: string; arrive: () => void; status: Promise<number | null> }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const [, job, op] = /\/jobs\/([^/]+)\/(\w+)$/.exec(new URL(String(input)).pathname)!;
    const body = JSON.parse(String(init!.body)) as { events?: { id: string }[] };
    const name = `${job} ${op === 'finish' ? 'finish' : body.events![0]!.id}`;
    const i = holds.findIndex((h) => h.name === name);
    let status = st.answer;
    if (i >= 0) {
      const [held] = holds.splice(i, 1);
      held!.arrive();
      status = await held!.status;
    }
    if (status !== null) return new Response(JSON.stringify({ error: 'Words from the server.' }), { status });
    taken.push(name);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  /** Holds the next call for this report: `arrived` settles when it reaches the server, `release` answers it. */
  function hold(name: string) {
    let arrive!: () => void;
    let release!: (status: number | null) => void;
    const arrived = new Promise<void>((done) => { arrive = done; });
    holds.push({ name, arrive, status: new Promise((done) => { release = done; }) });
    return { arrived, release };
  }
  const client = new RunnerClient({ baseUrl: 'http://server', spoolDir: dir, fetch: fetchFn });
  const said = t.mock.method(console, 'error', () => {});
  const file = (job: string) => join(dir, `${job}.jsonl`);
  return { st, taken, hold, client, said, file };
}
type World = ReturnType<typeof world>;

/** Starts a report while nothing is kept, so it goes straight to the server, and holds it there. */
async function inFlight(w: World, name: string, start: () => Promise<void>) {
  const held = w.hold(name);
  const done = start();
  await held.arrived;
  return { /** The server answers, and the report has ended: taken, or kept. */ answer: (status: number | null) => { held.release(status); return done; } };
}

/** Reports while the server is away, so the report is kept. */
async function keptAway(w: World, start: () => Promise<void>) {
  w.st.answer = 503;
  await start();
  w.st.answer = null;
}

/** Starts a flush and holds its send of this report. */
async function flushHeldAt(w: World, name: string) {
  const held = w.hold(name);
  const done = w.client.flush();
  await held.arrived;
  return { answer: (status: number | null) => { held.release(status); return done; } };
}

test('a report kept while a flush sends an earlier one of its job is sent by the next flush, once', async (t) => {
  const w = world(t);
  const a = await inFlight(w, 'j1 A', () => w.client.events('j1', event('A')));
  await keptAway(w, () => w.client.events('j1', event('B')));
  const flush = await flushHeldAt(w, 'j1 B');
  await a.answer(503);
  assert.equal(await flush.answer(null), true);
  assert.deepEqual(w.taken, ['j1 B']);
  assert.equal(w.client.pending(), 1, 'A still waits');
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ['j1 B', 'j1 A']);
  assert.equal(w.client.pending(), 0);
});

test('a finish report kept during a flush is not lost: the job stays unfinished until it has been sent', async (t) => {
  const w = world(t);
  const a = await inFlight(w, 'j1 finish', () => w.client.finish('j1', passed));
  await keptAway(w, () => w.client.events('j1', event('B')));
  const flush = await flushHeldAt(w, 'j1 B');
  await a.answer(503);
  await flush.answer(null);
  assert.deepEqual(w.client.unfinished(), ['j1']);
  assert.equal(w.client.pending(), 1);
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ['j1 B', 'j1 finish']);
  assert.deepEqual(w.client.unfinished(), []);
  assert.equal(w.client.pending(), 0);
});

for (const [status, how] of [[503, 'ends because the server takes nothing now'], [500, 'holds a report the server fails on']] as const) {
  test(`when the flush ${how}, that report and the one kept meanwhile both wait, in order`, async (t) => {
    const w = world(t);
    const a = await inFlight(w, 'j1 A', () => w.client.events('j1', event('A')));
    await keptAway(w, () => w.client.events('j1', event('B')));
    const flush = await flushHeldAt(w, 'j1 B');
    await a.answer(503);
    assert.equal(await flush.answer(status), false);
    assert.deepEqual(w.taken, []);
    assert.equal(w.client.pending(), 2);
    assert.equal(await w.client.flush(), true);
    assert.deepEqual(w.taken, ['j1 B', 'j1 A']);
    assert.equal(w.client.pending(), 0);
  });

  test(`when the flush ${how} after it sent an earlier one, only the sent one leaves the file`, async (t) => {
    const w = world(t);
    const a = await inFlight(w, 'j1 A', () => w.client.events('j1', event('A')));
    await keptAway(w, () => w.client.events('j1', event('B1')));
    await keptAway(w, () => w.client.events('j1', event('B2')));
    const flush = await flushHeldAt(w, 'j1 B2');
    await a.answer(503);
    assert.equal(await flush.answer(status), false);
    assert.deepEqual(w.taken, ['j1 B1']);
    assert.equal(w.client.pending(), 2);
    assert.equal(await w.client.flush(), true);
    assert.deepEqual(w.taken, ['j1 B1', 'j1 B2', 'j1 A']);
  });
}

test('when the report being flushed is refused for good, only that one is dropped', async (t) => {
  const w = world(t);
  const a = await inFlight(w, 'j1 A', () => w.client.events('j1', event('A')));
  await keptAway(w, () => w.client.events('j1', event('B')));
  const flush = await flushHeldAt(w, 'j1 B');
  await a.answer(503);
  assert.equal(await flush.answer(404), true);
  assert.equal(w.said.mock.callCount(), 1);
  assert.equal(w.client.pending(), 1, 'B is gone, A still waits');
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ['j1 A']);
  assert.equal(w.client.pending(), 0);
});

test('a later report of the job waits behind the one kept during the flush', async (t) => {
  const w = world(t);
  const a = await inFlight(w, 'j1 A', () => w.client.events('j1', event('A')));
  await keptAway(w, () => w.client.events('j1', event('B')));
  const flush = await flushHeldAt(w, 'j1 B');
  const later = w.client.events('j1', event('C'));
  await a.answer(503);
  await flush.answer(null);
  await later;
  assert.deepEqual(w.taken, ['j1 B']);
  assert.equal(w.client.pending(), 2);
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ['j1 B', 'j1 A', 'j1 C']);
});

test('a report of another job kept during the flush is not touched', async (t) => {
  const w = world(t);
  const other = await inFlight(w, 'j2 finish', () => w.client.finish('j2', passed));
  await keptAway(w, () => w.client.events('j1', event('B')));
  const flush = await flushHeldAt(w, 'j1 B');
  await other.answer(503);
  const before = readFileSync(w.file('j2'), 'utf8');
  assert.equal(await flush.answer(null), true);
  assert.equal(readFileSync(w.file('j2'), 'utf8'), before);
  assert.equal(existsSync(w.file('j1')), false);
  assert.deepEqual(w.client.unfinished(), ['j2']);
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ['j1 B', 'j2 finish']);
  assert.equal(w.client.pending(), 0);
});

test('with nothing kept meanwhile, the file is removed after the flush', async (t) => {
  const w = world(t);
  await keptAway(w, () => w.client.events('j1', event('B')));
  assert.equal(existsSync(w.file('j1')), true);
  assert.equal(await w.client.flush(), true);
  assert.equal(existsSync(w.file('j1')), false);
  assert.equal(w.client.pending(), 0);
});
