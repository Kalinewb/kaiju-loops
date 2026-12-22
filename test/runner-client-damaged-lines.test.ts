// A damaged line among the kept reports (valid JSON that is no report, or a write cut short) is dropped by itself: it
// stops no other report and takes none with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerClient } from '../runner/client.ts';
import { tempDir } from './helpers/git.ts';

const passed = { result: { outcome: 'passed' as const } };

/** A server that takes everything, or answers every call with `status`. `taken` holds what arrived, in order. */
function world(t: test.TestContext) {
  const home = tempDir('vibmngr-damaged-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'spool');
  const taken: string[] = [];
  const st: { status: number } = { status: 200 };
  const fetchFn: typeof fetch = async (input, init) => {
    const [, job, op] = /\/jobs\/([^/]+)\/(\w+)$/.exec(new URL(String(input)).pathname)!;
    if (st.status === 200) taken.push(op === 'log' ? `log ${job} ${String(init!.body)}` : `${op} ${job}`);
    return new Response(JSON.stringify(st.status === 200 ? { ok: true } : { error: 'Words from the server.' }), { status: st.status });
  };
  const client = new RunnerClient({ baseUrl: 'http://server', spoolDir: dir, fetch: fetchFn });
  const said = t.mock.method(console, 'error', () => {});
  const lines = () => said.mock.calls.map((c) => c.arguments.join(' '));
  const file = (job: string) => join(dir, `${job}.jsonl`);
  return { dir, st, taken, client, lines, file };
}

const log = (job: string, text: string) => JSON.stringify({ op: 'log', job, offset: 0, text });
const dropped = (file: string) => `Dropped an unreadable line from ${file}.`;

const damaged: [string, string][] = [
  ['null', 'null'],
  ['a number', '7'],
  ['a list', '[]'],
  ['an empty object', '{}'],
  ['an unknown op', '{"op":"private","job":"j1"}'],
  ['a report with no job', '{"op":"finish","body":{"error":"private"}}'],
  ['a report with an empty job', '{"op":"finish","job":"","body":{"error":"private"}}'],
  ['a log with a negative offset', '{"op":"log","job":"j1","offset":-1,"text":"private"}'],
  ['a log with a broken offset', '{"op":"log","job":"j1","offset":1.5,"text":"private"}'],
  ['a log with no text', '{"op":"log","job":"j1","offset":0,"private":1}'],
  ['events that are no list', '{"op":"events","job":"j1","events":"private"}'],
  ['a finish with no body', '{"op":"finish","job":"j1","private":1}'],
];
for (const [what, bad] of damaged) {
  test(`a kept line that is ${what} is dropped and said once, and everything else is sent`, async (t) => {
    const w = world(t);
    mkdirSync(w.dir, { recursive: true });
    writeFileSync(w.file('j1'), `${log('j1', 'before')}\n${bad}\n${log('j1', 'after')}\n`);
    writeFileSync(w.file('j2'), `${log('j2', 'other')}\n`);
    assert.deepEqual(w.client.unfinished(), []);
    assert.equal(await w.client.flush(), true);
    assert.deepEqual(w.taken.filter((c) => c.startsWith('log j1')), ['log j1 before', 'log j1 after']);
    assert.ok(w.taken.includes('log j2 other'));
    assert.equal(w.taken.length, 3);
    assert.deepEqual(w.lines(), [dropped(w.file('j1'))]);
    assert.equal(w.client.pending(), 0);
    assert.equal(existsSync(w.file('j1')), false);
  });
}

test('a damaged line in one job\'s file does not stop a live report of another job', async (t) => {
  const w = world(t);
  mkdirSync(w.dir, { recursive: true });
  writeFileSync(w.file('j1'), 'null\n');
  await w.client.finish('j2', passed);
  assert.deepEqual(w.taken, ['finish j2']);
  assert.equal(w.client.pending(), 0);
});

test('a time kept for a damaged line is forgotten', async (t) => {
  const w = world(t);
  mkdirSync(w.dir, { recursive: true });
  writeFileSync(w.file('j1'), '{}\n');
  const state = join(w.dir, 'state.json');
  writeFileSync(state, JSON.stringify({ failing: { [createHash('sha256').update('{}').digest('hex')]: 1 }, lost: {} }));
  assert.equal(await w.client.flush(), true);
  assert.equal(existsSync(state), false);
});

/**
 * Keeps a finish report of j1 while its file still ends as `kept` leaves it. A flush rewrites every file it stops at, with
 * a newline, so an older file of another job holds the flush up before it reaches j1's.
 */
async function keepBehind(w: ReturnType<typeof world>, kept: string) {
  mkdirSync(w.dir, { recursive: true });
  writeFileSync(w.file('j0'), `${log('j0', 'older')}\n`);
  writeFileSync(w.file('j1'), kept);
  utimesSync(w.file('j0'), 1_000, 1_000);
  utimesSync(w.file('j1'), 2_000, 2_000);
  w.st.status = 503;
  await w.client.finish('j1', passed);
  w.st.status = 200;
  assert.equal(await w.client.flush(), true);
  assert.equal(w.client.pending(), 0);
}

test('a report kept after a cut line arrives, and only the cut line is dropped', async (t) => {
  const w = world(t);
  await keepBehind(w, `${log('j1', 'first')}\n{"op":"log","job":"j1","offset":5,"text":"private cu`);
  assert.deepEqual(w.taken.filter((c) => c.includes(' j1')), ['log j1 first', 'finish j1']);
  assert.deepEqual(w.lines(), [dropped(w.file('j1'))]);
});

test('a whole last report without its newline is sent, and so is the next one, in order', async (t) => {
  const w = world(t);
  await keepBehind(w, log('j1', 'whole'));
  assert.deepEqual(w.taken.filter((c) => c.includes(' j1')), ['log j1 whole', 'finish j1']);
  assert.deepEqual(w.lines(), []);
});

for (const [what, before] of [['no file yet', null], ['an empty file', '']] as const) {
  test(`keeping reports with ${what} adds no empty line`, async (t) => {
    const w = world(t);
    if (before !== null) { mkdirSync(w.dir, { recursive: true }); writeFileSync(w.file('j1'), before); }
    w.st.status = 503;
    await w.client.log('j1', 0, 'one');
    await w.client.log('j1', 0, 'two');
    assert.equal(readFileSync(w.file('j1'), 'utf8'), `${log('j1', 'one')}\n${log('j1', 'two')}\n`);
    assert.equal(w.client.pending(), 2);
  });
}
