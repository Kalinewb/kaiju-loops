// A kept report that is dropped is said once, and a dropped log piece does not take the rest of its job's log with it:
// a plain note stands where text was lost and what follows still arrives.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { RunnerClient } from '../runner/client.ts';
import { words } from '../shared/words.ts';
import { tempDir } from './helpers/git.ts';

const NOTE = `${words('log_part_refused').plain}\n`;

interface Put { job: string; offset: number; text: string }

/** A server that keeps a log per job by the same rules as the real one: a replayed part is skipped, a gap answers 409. */
function world(t: test.TestContext) {
  const dir = tempDir('vibmngr-dropped-piece-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs = new Map<string, Buffer>();
  const heard: string[] = [];
  const puts: Put[] = [];
  const st: {
    away: boolean;
    refuse: (p: Put) => number | null;
    /** The server does its work, then the reply never arrives. */
    loseReply: (p: Put) => boolean;
  } = { away: false, refuse: () => null, loseReply: () => false };
  const reply = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status });
  const fetchFn: typeof fetch = async (input, init) => {
    if (st.away) throw new Error('offline');
    const url = new URL(String(input));
    const [, job, op] = /\/jobs\/([^/]+)\/(\w+)$/.exec(url.pathname)!;
    if (op !== 'log') { heard.push(`${op} ${job}`); return reply(200, { ok: true }); }
    const offset = Number(url.searchParams.get('offset'));
    const body = Buffer.from(String(init!.body), 'utf8');
    const put = { job: job!, offset, text: body.toString('utf8') };
    puts.push(put);
    const status = st.refuse(put);
    if (status !== null) return reply(status, { error: 'Words from the server.' });
    const held = logs.get(job!) ?? Buffer.alloc(0);
    if (offset > held.length) return reply(409, { error: 'Words from the server.', code: 'runner_log_gap', size: held.length });
    const next = Buffer.concat([held, body.subarray(Math.min(held.length - offset, body.length))]);
    logs.set(job!, next);
    heard.push(`log ${job}`);
    if (st.loseReply(put)) throw new Error('connection reset');
    return reply(200, { ok: true, size: next.length });
  };
  const client = new RunnerClient({ baseUrl: 'http://server', token: 'test-token', spoolDir: dir, fetch: fetchFn });
  const said = t.mock.method(console, 'error', () => {});
  const log = (job: string) => (logs.get(job) ?? Buffer.alloc(0)).toString('utf8');
  const lines = () => said.mock.calls.map((c) => c.arguments.join(' '));
  return { client, st, logs, heard, puts, log, lines };
}

/** Keeps the pieces (and, when asked, the finish) of one job while the server is away, at the runner's own offsets. */
async function keep(w: ReturnType<typeof world>, job: string, pieces: string[], finish = false) {
  w.st.away = true;
  let offset = 0;
  for (const piece of pieces) offset += await w.client.log(job, offset, piece);
  if (finish) await w.client.finish(job, { result: { outcome: 'passed' } });
  w.st.away = false;
  return offset;
}

const times = (text: string, part: string) => text.split(part).length - 1;
// Each dropped piece here is longer than the note, so what follows would start past the end of the server's log.
const ONE = 'first piece\n';
const TWO = `private second piece ${'x'.repeat(200)}\n`;
const THREE = 'third piece\n';

test('a refused middle piece leaves the first piece, one note, the third piece and the finish, in that order', async (t) => {
  const w = world(t);
  await keep(w, 'j1', [ONE, TWO, THREE], true);
  w.st.refuse = (p) => (p.text === TWO ? 413 : null);
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}`);
  assert.deepEqual(w.heard, ['log j1', 'log j1', 'log j1', 'finish j1'], 'the piece, the note, the third piece, then the finish');
  assert.equal(w.client.pending(), 0);
});

test('with two more pieces after the dropped one, both arrive and the note is there once', async (t) => {
  const w = world(t);
  await keep(w, 'j1', [ONE, TWO, THREE, 'fourth piece\n'], true);
  w.st.refuse = (p) => (p.text === TWO ? 413 : null);
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}fourth piece\n`);
  assert.equal(times(w.log('j1'), NOTE), 1);
});

test('a live piece sent after the spool is empty also arrives', async (t) => {
  const w = world(t);
  const end = await keep(w, 'j1', [ONE, TWO, THREE]);
  w.st.refuse = (p) => (p.text === TWO ? 413 : null);
  assert.equal(await w.client.flush(), true);
  assert.equal(w.client.pending(), 0);
  w.puts.length = 0;
  assert.equal(await w.client.log('j1', end, 'live piece\n'), 11);
  assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}live piece\n`);
  assert.equal(w.puts.length, 1, 'the runner knows where the text goes now');
  assert.equal(w.client.pending(), 0);
});

test('a live piece that is the first to meet the gap gets the note and arrives', async (t) => {
  const w = world(t);
  const end = await keep(w, 'j1', [ONE, TWO]);
  w.st.refuse = (p) => (p.text === TWO ? 413 : null);
  await w.client.flush();
  await w.client.log('j1', end, 'live piece\n');
  assert.equal(w.log('j1'), `${ONE}${NOTE}live piece\n`);
});

test('one line is printed for the refused report, naming the job, the kind and the status but none of the text', async (t) => {
  const w = world(t);
  await keep(w, 'j1', [ONE, TWO, THREE], true);
  w.st.refuse = (p) => (p.text === TWO ? 413 : null);
  await w.client.flush();
  await w.client.flush();
  assert.deepEqual(w.lines(), ['Dropped the log report of job j1: the server refused it (413).']);
});

test('text with multi-byte characters keeps its bytes whole', async (t) => {
  const w = world(t);
  const first = 'é😀 first\n', lost = 'ü'.repeat(100), after = '😀€é after\n'.repeat(3);
  await keep(w, 'j1', [first, lost, after]);
  w.st.refuse = (p) => (p.text === lost ? 413 : null);
  await w.client.flush();
  assert.deepEqual(w.logs.get('j1'), Buffer.from(`${first}${NOTE}${after}`, 'utf8'));
});

test('a lost piece shorter than the note costs no byte of what follows', async (t) => {
  const w = world(t);
  const after = 'é😀 the third piece\n';
  const end = await keep(w, 'j1', [ONE, 'ab', after, 'fourth piece\n']);
  w.st.refuse = (p) => (p.text === 'ab' ? 413 : null);
  await w.client.flush();
  await w.client.log('j1', end, 'live piece\n');
  assert.equal(w.log('j1'), `${ONE}${NOTE}${after}fourth piece\nlive piece\n`);
});

test('a second lost piece of the same job adds no second note, and what follows still arrives', async (t) => {
  const w = world(t);
  const again = `again lost ${'y'.repeat(200)}\n`;
  await keep(w, 'j1', [ONE, TWO, THREE, again, 'last piece\n']);
  w.st.refuse = (p) => (p.text === TWO || p.text === again ? 413 : null);
  await w.client.flush();
  assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}last piece\n`);
});

test("another job's reports are not affected", async (t) => {
  const w = world(t);
  await keep(w, 'j1', [ONE, TWO, THREE], true);
  await keep(w, 'j2', ['other one\n', 'other two\n'], true);
  w.st.refuse = (p) => (p.text === TWO ? 413 : null);
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log('j2'), 'other one\nother two\n');
  assert.deepEqual(w.heard.filter((h) => h.endsWith(' j2')), ['log j2', 'log j2', 'finish j2']);
  assert.deepEqual(w.puts.filter((p) => p.job === 'j2').map((p) => p.offset), [0, 10]);
});

for (const [what, hit] of [['the note', (p: Put) => p.text === NOTE], ['the piece sent after the note', (p: Put) => p.text === THREE && p.offset === ONE.length + Buffer.byteLength(NOTE)]] as const) {
  test(`when the reply to ${what} is lost, the next try repeats nothing`, async (t) => {
    const w = world(t);
    await keep(w, 'j1', [ONE, TWO, THREE], true);
    w.st.refuse = (p) => (p.text === TWO ? 413 : null);
    let lose = true;
    w.st.loseReply = (p) => { const now = lose && hit(p); if (now) lose = false; return now; };
    assert.equal(await w.client.flush(), false);
    assert.equal(w.client.pending(), 2, 'the piece and the finish are kept');
    assert.equal(await w.client.flush(), true);
    assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}`);
    assert.equal(w.heard.at(-1), 'finish j1');
  });
}

test('a note the server fails on is kept with its piece and tried once for each try', async (t) => {
  const w = world(t);
  await keep(w, 'j1', [ONE, TWO, THREE]);
  w.st.refuse = (p) => (p.text === TWO ? 413 : p.text === NOTE ? 500 : null);
  assert.equal(await w.client.flush(), false);
  assert.equal(w.client.pending(), 1);
  w.puts.length = 0;
  assert.equal(await w.client.flush(), false);
  assert.deepEqual(w.puts.map((p) => p.text), [THREE, NOTE]);
  w.st.refuse = () => null;
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}`);
});

test('a 409 that is not a gap with a size is refused as before: dropped, said once, no note', async (t) => {
  for (const extra of [{}, { code: 'runner_log_gap' }, { code: 'runner_log_gap', size: 1.5 }, { code: 'runner_log_gap', size: 99 }, { code: 'runner_job_not_handed', size: 0 }]) {
    const dir = tempDir('vibmngr-dropped-piece-409-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let calls = 0;
    const client = new RunnerClient({ baseUrl: 'http://server', token: 'test-token', spoolDir: dir, fetch: (async () => {
      calls++;
      return new Response(JSON.stringify({ error: 'Words from the server.', ...extra }), { status: 409 });
    }) as typeof fetch });
    await assert.rejects(client.log('j1', 50, 'text\n'), { status: 409 });
    assert.equal(calls, 1, JSON.stringify(extra));
  }
});
