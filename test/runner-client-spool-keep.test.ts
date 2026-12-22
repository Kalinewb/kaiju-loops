// What a job reports must not be lost when the server, or something in front of it, turns it away for a while.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerClient } from '../runner/client.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

/** A server that answers each call with whatever status `answer` picks, and notes what it was asked and what it took. */
function world(t: { after(fn: () => void): void }) {
  const dir = tempDir('vibmngr-spool-keep-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked: string[] = [];
  const taken: string[] = [];
  const st: { answer: (path: string) => number } = { answer: () => 200 };
  const fetchFn: typeof fetch = async (input, init) => {
    const path = String(input).replace('http://server/api/runner/jobs/', '').split('?')[0]!;
    const call = `${init?.method} ${path}`;
    asked.push(call);
    const status = st.answer(path);
    if (status === 200) taken.push(call);
    return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: 'Plain words.' }), { status });
  };
  const client = new RunnerClient({ baseUrl: 'http://server', token: 'test-token', spoolDir: dir, fetch: fetchFn, timeoutMs: 1000 });
  /** The reports waiting for one job, in the order they will be sent. */
  const waiting = (job: string) => readFileSync(join(dir, `${job}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { op: string }).op);
  return { dir, asked, taken, st, client, waiting };
}
/** One job's calls, in the order they were taken. Order is promised within a job, not between jobs. */
const of = (calls: string[], job: string) => calls.filter((c) => c.includes(` ${job}/`));
const ev = (text: string): RunnerEvent => ({ id: crypto.randomUUID(), kind: 'progress', data: { text } });

/** Fills the spool with three reports for one job and one for another, while the server is not ready. */
async function fill(w: ReturnType<typeof world>) {
  w.st.answer = () => 503;
  await w.client.events('j1', [ev('a')]);
  await w.client.log('j1', 0, 'log text');
  await w.client.finish('j1', { result: { outcome: 'passed' } });
  await w.client.events('j2', [ev('b')]);
  assert.equal(w.client.pending(), 4);
  w.asked.length = 0;
}

for (const status of [502, 504]) {
  const reports: [string, (c: RunnerClient) => Promise<unknown>][] = [
    ['events', (c) => c.events('j1', [ev('x')])],
    ['log', (c) => c.log('j1', 0, 'text\n')],
    ['finish', (c) => c.finish('j1', { result: { outcome: 'passed' } })],
  ];
  for (const [op, report] of reports) {
    test(`a live ${op} report answered ${status} does not throw and is kept`, async (t) => {
      const w = world(t);
      w.st.answer = () => status;
      await report(w.client);
      assert.equal(w.asked.length, 1);
      assert.equal(w.client.pending(), 1);
      assert.deepEqual(w.waiting('j1'), [op]);
    });
  }
}

for (const status of [502, 504, 401, 403, 429]) {
  test(`a flush answered ${status} keeps that report and all behind it, and sends them once the server accepts again`, async (t) => {
    const w = world(t);
    await fill(w);
    w.st.answer = (path) => (path === 'j1/log' ? status : 200);
    assert.equal(await w.client.flush(), false);
    assert.deepEqual(w.asked, ['POST j1/events', 'PUT j1/log'], 'nothing behind the refused report is tried');
    assert.equal(w.client.pending(), 3);
    assert.deepEqual(w.waiting('j1'), ['log', 'finish']);
    assert.deepEqual(w.waiting('j2'), ['events']);

    w.st.answer = () => 200;
    w.taken.length = 0;
    assert.equal(await w.client.flush(), true);
    assert.deepEqual(of(w.taken, 'j1'), ['PUT j1/log', 'POST j1/finish']);
    assert.deepEqual(of(w.taken, 'j2'), ['POST j2/events']);
    assert.equal(w.client.pending(), 0);
  });
}

test('a damaged line in a spool file is skipped and the reports after it are still sent', async (t) => {
  const w = world(t);
  await fill(w);
  const file = join(w.dir, 'j1.jsonl');
  const [first, ...rest] = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  writeFileSync(file, `${[first, '{"op":"log","job":"j1","off', ...rest].join('\n')}\n`);

  // Refused right after the damaged line: what was already taken must not be kept, or it would be sent twice.
  w.st.answer = (path) => (path === 'j1/log' ? 429 : 200);
  assert.equal(await w.client.flush(), false);
  assert.deepEqual(w.waiting('j1'), ['log', 'finish']);

  w.st.answer = () => 200;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(of(w.taken, 'j1'), ['POST j1/events', 'PUT j1/log', 'POST j1/finish']);
  assert.deepEqual(of(w.taken, 'j2'), ['POST j2/events']);
  assert.equal(w.client.pending(), 0);
});

test('a damaged line in the middle of a flush does not stop the reports after it', async (t) => {
  const w = world(t);
  await fill(w);
  const file = join(w.dir, 'j1.jsonl');
  const [first, ...rest] = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  writeFileSync(file, `${[first, 'not a report', ...rest].join('\n')}\n`);

  w.st.answer = () => 200;
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.taken, ['POST j1/events', 'PUT j1/log', 'POST j1/finish', 'POST j2/events']);
  assert.equal(w.client.pending(), 0);
});
