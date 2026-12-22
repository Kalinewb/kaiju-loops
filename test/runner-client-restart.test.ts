// A restart of the runner (every update of its machine) must not start a failing report's time again or lose where a
// job's log was shifted, and a kept line that cannot be read is said. A restart is a second client on the same folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerClient } from '../runner/client.ts';
import { words } from '../shared/words.ts';
import { tempDir } from './helpers/git.ts';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const NOTE = `${words('log_part_refused').plain}\n`;
const TOKEN = 'vmr_secret-token-value-0123456789';
const passed = { result: { outcome: 'passed' as const } };

interface Call { op: string; job: string; offset: number; text: string }

/** A server that keeps a log per job by the same rules as the real one: a replayed part is skipped, a gap answers 409. */
function world(t: test.TestContext) {
  const home = tempDir('vibmngr-restart-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'spool');
  const logs = new Map<string, Buffer>();
  const taken: string[] = [];
  const st: {
    time: number;
    /** The status the server answers this call with, or null to take it. */
    answer: (c: Call) => number | null;
    /** The server does its work, then the reply never arrives. */
    loseReply: (c: Call) => boolean;
  } = { time: 1_000_000_000, answer: () => null, loseReply: () => false };
  const reply = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status });
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, job, op] = /\/jobs\/([^/]+)\/(\w+)$/.exec(url.pathname)!;
    const call = { op: op!, job: job!, offset: Number(url.searchParams.get('offset')), text: String(init!.body) };
    const status = st.answer(call);
    if (status !== null) return reply(status, { error: 'Words from the server.' });
    if (op === 'log') {
      const body = Buffer.from(call.text, 'utf8');
      const held = logs.get(job!) ?? Buffer.alloc(0);
      if (call.offset > held.length) return reply(409, { error: 'Words from the server.', code: 'runner_log_gap', size: held.length });
      logs.set(job!, Buffer.concat([held, body.subarray(Math.min(held.length - call.offset, body.length))]));
    }
    taken.push(`${op} ${job}`);
    if (st.loseReply(call)) throw new Error('connection reset');
    return reply(200, { ok: true });
  };
  const start = () => new RunnerClient({ baseUrl: 'http://server', token: TOKEN, spoolDir: dir, fetch: fetchFn, now: () => st.time });
  const said = t.mock.method(console, 'error', () => {});
  const lines = () => said.mock.calls.map((c) => c.arguments.join(' '));
  const log = (job: string) => (logs.get(job) ?? Buffer.alloc(0)).toString('utf8');
  const stateFile = join(dir, 'state.json');
  const state = () => readFileSync(stateFile, 'utf8');
  return { dir, st, taken, start, lines, log, stateFile, state };
}

/** Keeps the pieces (and, when asked, the finish) of one job while the server is away, at the runner's own offsets. */
async function keep(w: ReturnType<typeof world>, client: RunnerClient, job: string, pieces: string[], finish = false) {
  const before = w.st.answer;
  w.st.answer = () => 503;
  let offset = 0;
  for (const piece of pieces) offset += await client.log(job, offset, piece);
  if (finish) await client.finish(job, passed);
  w.st.answer = before;
  return offset;
}

for (const restart of [true, false]) {
  test(`the hour after which a job is let go counts from the first failure, ${restart ? 'across a restart' : 'without a restart'}`, async (t) => {
    const w = world(t);
    w.st.answer = () => 500;
    let client = w.start();
    await client.finish('j1', passed);
    w.st.time += 40 * MINUTE;
    if (restart) client = w.start();
    assert.deepEqual(client.unfinished(), ['j1']);
    w.st.time += 25 * MINUTE;
    assert.deepEqual(client.unfinished(), []);
    assert.equal(client.pending(), 1, 'the report itself is still kept');
  });
}

test('a report that first failed 23 hours ago is dropped one hour after a restart, and said once', async (t) => {
  const w = world(t);
  w.st.answer = () => 500;
  await w.start().finish('j1', passed);
  w.st.time += 23 * HOUR;
  const again = w.start();
  assert.equal(await again.flush(), false);
  assert.equal(again.pending(), 1);
  w.st.time += HOUR;
  assert.equal(await again.flush(), true);
  assert.equal(await again.flush(), true);
  assert.equal(again.pending(), 0);
  assert.deepEqual(w.lines(), ['Dropped the finish report of job j1: the server has failed on it for 24 hours.']);
  assert.equal(existsSync(w.stateFile), false);
});

const ONE = 'first piece\n', THREE = 'third piece é😀\n', FOUR = 'fourth piece\n';
const lostPieces = [['longer', `private lost piece ${'x'.repeat(200)}\n`], ['shorter', 'ab']] as const;
assert.ok(Buffer.byteLength(lostPieces[0][1]) > Buffer.byteLength(NOTE) && Buffer.byteLength(lostPieces[1][1]) < Buffer.byteLength(NOTE));

for (const [what, lost] of lostPieces) {
  test(`after a restart, the pieces that follow a lost piece ${what} than the note arrive whole, with one note`, async (t) => {
    const w = world(t);
    const client = w.start();
    const end = await keep(w, client, 'j1', [ONE, lost, THREE, FOUR]);
    w.st.answer = (c) => (c.text === lost ? 413 : c.text === FOUR ? 429 : null);
    assert.equal(await client.flush(), false);
    assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}`);

    w.st.answer = () => null;
    const again = w.start();
    assert.equal(await again.flush(), true);
    await again.log('j1', end, 'live piece\n');
    assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}${FOUR}live piece\n`);
  });

  test(`when the reply to the note is lost just before a restart, a lost piece ${what} than the note still adds one note`, async (t) => {
    const w = world(t);
    const client = w.start();
    const end = await keep(w, client, 'j1', [ONE, lost, THREE, FOUR]);
    w.st.answer = (c) => (c.text === lost ? 413 : null);
    w.st.loseReply = (c) => c.text === NOTE;
    assert.equal(await client.flush(), false);
    assert.equal(w.log('j1'), `${ONE}${NOTE}`);

    w.st.loseReply = () => false;
    const again = w.start();
    assert.equal(await again.flush(), true);
    await again.log('j1', end, 'live piece\n');
    assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}${FOUR}live piece\n`);
  });
}

test('a live piece after a restart goes to its shifted place, also when nothing is kept', async (t) => {
  const w = world(t);
  const client = w.start();
  const end = await keep(w, client, 'j1', [ONE, 'ab']);
  w.st.answer = (c) => (c.text === 'ab' ? 413 : null);
  await client.flush();
  await client.log('j1', end, THREE);
  const again = w.start();
  await again.log('j1', end + Buffer.byteLength(THREE), FOUR);
  assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}${FOUR}`);
});

test('state.json holds no report text and no token, and is gone once all was sent and the job finished', async (t) => {
  const w = world(t);
  const client = w.start();
  const lost = `private lost piece ${'x'.repeat(200)}\n`;
  await keep(w, client, 'j1', [ONE, lost, THREE], true);
  w.st.answer = (c) => (c.text === lost ? 413 : c.op === 'finish' ? 500 : null);
  assert.equal(await client.flush(), false);
  const kept = w.state();
  for (const secret of ['piece', 'private', 'passed', 'outcome', TOKEN, 'http', words('log_part_refused').plain]) assert.ok(!kept.includes(secret), `state.json holds ${secret}`);
  assert.deepEqual(Object.keys(JSON.parse(kept).lost), ['j1']);
  assert.equal(Object.keys(JSON.parse(kept).failing).length, 1);
  assert.equal(client.pending(), 1, 'state.json is not counted as a report');

  w.st.answer = () => null;
  assert.equal(await client.flush(), true);
  assert.deepEqual(readdirSync(w.dir), []);
});

for (const [how, finish] of [['taken at once', null], ['refused at once', 404], ['refused from the spool', 404]] as const) {
  test(`a job's shift is forgotten when its finish report is ${how}`, async (t) => {
    const w = world(t);
    const client = w.start();
    const end = await keep(w, client, 'j1', [ONE, 'ab']);
    w.st.answer = (c) => (c.text === 'ab' ? 413 : c.op === 'finish' ? finish : null);
    await client.flush();
    await client.log('j1', end, THREE);
    assert.ok(existsSync(w.stateFile));
    if (how === 'refused from the spool') {
      await keep(w, client, 'j1', [], true);
      await client.flush();
    } else await client.finish('j1', passed).catch(() => undefined);
    assert.equal(existsSync(w.stateFile), false);
  });
}

test('a time whose report no longer waits is left out', async (t) => {
  const w = world(t);
  w.st.answer = () => 500;
  await w.start().finish('j1', passed);
  rmSync(join(w.dir, 'j1.jsonl'));
  assert.deepEqual(w.start().unfinished(), []);
  assert.equal(existsSync(w.stateFile), false);
});

const damaged: [string, string][] = [
  ['cut short', '{"failing":{"private'],
  ['a list', '["private"]'],
  ['of another form', '{"failing":{"private":"yesterday"},"lost":{}}'],
  ['wrong in a shift', '{"failing":{},"lost":{"j1":{"noteAt":"private","shift":1}}}'],
];
for (const [what, text] of damaged) {
  test(`a state.json that is ${what} counts as empty, is said once without its contents, and reports are still sent`, async (t) => {
    const w = world(t);
    await keep(w, w.start(), 'j1', [ONE], true);
    writeFileSync(w.stateFile, text);
    const again = w.start();
    assert.deepEqual(again.unfinished(), ['j1']);
    assert.equal(await again.flush(), true);
    assert.equal(w.log('j1'), ONE);
    assert.deepEqual(w.taken, ['log j1', 'finish j1']);
    assert.deepEqual(w.lines(), [`Could not use ${w.stateFile}, so it counts as empty.`]);
  });
}

test('a time in the future counts as now', async (t) => {
  const w = world(t);
  w.st.answer = () => 500;
  await w.start().finish('j1', passed);
  const kept = JSON.parse(w.state()) as { failing: Record<string, number> };
  for (const key of Object.keys(kept.failing)) kept.failing[key] = w.st.time + 48 * HOUR;
  writeFileSync(w.stateFile, JSON.stringify(kept));

  assert.deepEqual(w.start().unfinished(), ['j1']);
  w.st.time += HOUR;
  assert.deepEqual(w.start().unfinished(), [], 'the hour ran from the first read, also over a second restart');
  w.st.answer = () => null;
  assert.equal(await w.start().flush(), true);
  assert.deepEqual(w.taken, ['finish j1']);
});

test('when state.json cannot be written, reports are kept and sent as before', async (t) => {
  const w = world(t);
  mkdirSync(w.stateFile, { recursive: true });
  const client = w.start();
  w.st.answer = () => 500;
  await client.finish('j2', passed);
  assert.equal(client.pending(), 1);
  const end = await keep(w, client, 'j1', [ONE, 'ab', THREE]);
  w.st.answer = (c) => (c.text === 'ab' ? 413 : null);
  assert.equal(await client.flush(), true);
  await client.log('j1', end, FOUR);
  await client.finish('j1', passed);
  assert.equal(w.log('j1'), `${ONE}${NOTE}${THREE}${FOUR}`);
  assert.deepEqual(w.taken.filter((c) => c.startsWith('finish')), ['finish j2', 'finish j1']);
  assert.equal(client.pending(), 0);
  assert.ok(statSync(w.stateFile).isDirectory());
  assert.ok(w.lines().some((l) => l.startsWith(`Could not write ${w.stateFile} (`)));
});

test('a cut line in the middle of a spool file is said with the path and none of its text, and the rest arrives', async (t) => {
  const w = world(t);
  const client = w.start();
  w.st.answer = () => 503;
  await client.log('j1', 0, ONE);
  const file = join(w.dir, 'j1.jsonl');
  appendFileSync(file, '{"op":"log","job":"j1","offset":12,"text":"private cut\n');
  await client.finish('j1', passed);
  w.st.answer = () => null;
  assert.equal(await client.flush(), true);
  assert.deepEqual(w.taken, ['log j1', 'finish j1']);
  assert.deepEqual(w.lines(), [`Dropped an unreadable line from ${file}.`]);
  assert.equal(client.pending(), 0);
});

test('joining makes no folder and no file', async (t) => {
  const home = tempDir('vibmngr-restart-join-');
  const from = process.cwd();
  process.chdir(home);
  t.after(() => { process.chdir(from); rmSync(home, { recursive: true, force: true }); });
  await RunnerClient.join('http://server', { code: 'code', name: 'machine', os: 'linux', cores: 1, mem_mb: 1, version: '1' },
    async () => new Response(JSON.stringify({ token: TOKEN }), { status: 200 }));
  assert.deepEqual(readdirSync(home), []);
});
