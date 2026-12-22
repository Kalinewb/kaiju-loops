// A full disk on the runner's machine: a kept file that cannot be written again stays as it was, never stops a live
// report, and the lines that were dealt with are not sent again. A folder where the temporary file would be written makes a
// rewrite fail. When nothing is left the file is removed instead, so a failing removal is imitated for that case.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { RunnerClient } from '../runner/client.ts';
import { words } from '../shared/words.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

const NOTE = `${words('log_part_refused').plain}\n`;
const TOKEN = 'vmr_secret-token-value-0123456789';
const passed = { result: { outcome: 'passed' as const } };
const event = (id: string): RunnerEvent => ({ id, kind: 'progress', data: { text: `private text of ${id}` } });

interface Call { op: string; job: string; offset: number; text: string }

/** A server that keeps a log per job by the same rules as the real one: a replayed part is skipped, a gap answers 409. */
function world(t: test.TestContext) {
  const home = tempDir('vibmngr-disk-full-');
  const dir = join(home, 'spool');
  const logs = new Map<string, Buffer>();
  /** What the server took, in order: the op, the job and, for events, their ids, for a log its text. */
  const taken: string[] = [];
  const st: { time: number; answer: (c: Call) => number | null } = { time: 1_000_000_000, answer: () => null };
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
    const what = op === 'events' ? ` ${(JSON.parse(call.text) as { events: RunnerEvent[] }).events.map((e) => e.id).join(',')}` : '';
    taken.push(`${op} ${job}${what}`);
    return reply(200, { ok: true });
  };
  const start = () => new RunnerClient({ baseUrl: 'http://server', token: TOKEN, spoolDir: dir, fetch: fetchFn, now: () => st.time });
  const said = t.mock.method(console, 'error', () => {});
  const lines = () => said.mock.calls.map((c) => c.arguments.join(' '));
  const log = (job: string) => (logs.get(job) ?? Buffer.alloc(0)).toString('utf8');
  const file = (job: string) => join(dir, `${job}.jsonl`);
  const inFile = (job: string) => readFileSync(file(job), 'utf8').split('\n').filter(Boolean).length;
  const stateFile = join(dir, 'state.json');
  const shifted = () => (existsSync(stateFile) ? Object.keys((JSON.parse(readFileSync(stateFile, 'utf8')) as { lost: object }).lost) : []);

  /** The job's file cannot be written again: no temporary file can be made. */
  const fill = (job: string) => mkdirSync(`${file(job)}.tmp`, { recursive: true });
  const free = (job: string) => rmSync(`${file(job)}.tmp`, { recursive: true, force: true });
  /** The job's file cannot be removed either, as in a folder that cannot be written. Returns what lets it work again. */
  const lock = (job: string) => {
    const real = fs.rmSync;
    const mock = t.mock.method(fs, 'rmSync', (path: string, options?: fs.RmOptions) => {
      if (path === file(job)) throw Object.assign(new Error('not permitted'), { code: 'EACCES' });
      real(path, options);
    });
    syncBuiltinESMExports();
    return () => { mock.mock.restore(); syncBuiltinESMExports(); };
  };
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); rmSync(home, { recursive: true, force: true }); });

  /** Keeps reports while the server is away. */
  const away = async (report: () => Promise<unknown>) => {
    const before = st.answer;
    st.answer = () => 503;
    await report();
    st.answer = before;
  };
  return { dir, st, taken, start, lines, log, file, inFile, shifted, fill, free, lock, away };
}

/** Keeps three events of one job, and lets the server fail on the one named. */
async function threeKept(w: ReturnType<typeof world>, client: RunnerClient, job: string) {
  await w.away(async () => { for (const n of [1, 2, 3]) await client.events(job, [event(`${job}-${n}`)]); });
}
const failsOn = (id: string) => (c: Call) => (c.text.includes(`"${id}"`) ? 500 : null);
const rewriteLine = (w: ReturnType<typeof world>, job: string, code: string) => `Could not rewrite ${w.file(job)} (${code}). It stays as it was for now.`;

test('a job whose kept file cannot be written again does not stop a live finish or the other jobs', async (t) => {
  const w = world(t);
  const client = w.start();
  await threeKept(w, client, 'a');
  await w.away(() => client.events('c', [event('c-1')]));
  const before = readFileSync(w.file('a'), 'utf8');
  w.fill('a');
  w.st.answer = failsOn('a-3');
  await client.finish('b', passed);
  assert.deepEqual(w.taken, ['events a a-1', 'events a a-2', 'events c c-1', 'finish b']);
  assert.equal(readFileSync(w.file('a'), 'utf8'), before, 'the file stays as it was');
  assert.equal(existsSync(w.file('c')), false);
  assert.deepEqual(w.lines(), [rewriteLine(w, 'a', 'EISDIR')]);
});

test('lines that were dealt with are not sent again, and the file goes once it can be written', async (t) => {
  const w = world(t);
  const client = w.start();
  await threeKept(w, client, 'a');
  w.fill('a');
  w.st.answer = failsOn('a-3');
  assert.equal(await client.flush(), false);
  assert.equal(await client.flush(), false);
  assert.deepEqual(w.taken, ['events a a-1', 'events a a-2']);
  assert.equal(w.inFile('a'), 3);
  assert.equal(client.pending(), 1, 'lines that were dealt with are not counted');
  assert.deepEqual(w.lines(), [rewriteLine(w, 'a', 'EISDIR'), rewriteLine(w, 'a', 'EISDIR')], 'one line for each failed rewrite');

  w.free('a');
  assert.equal(await client.flush(), false);
  assert.equal(w.inFile('a'), 1, 'the next rewrite takes out what was dealt with');
  w.st.answer = () => null;
  assert.equal(await client.flush(), true);
  assert.deepEqual(w.taken, ['events a a-1', 'events a a-2', 'events a a-3']);
  assert.deepEqual(readdirSync(w.dir), []);
  assert.equal(client.pending(), 0);
});

test('a live finish of the job itself follows its kept reports, in order', async (t) => {
  const w = world(t);
  const client = w.start();
  await threeKept(w, client, 'a');
  w.fill('a');
  await client.finish('a', passed);
  assert.deepEqual(w.taken, ['events a a-1', 'events a a-2', 'events a a-3', 'finish a']);
});

test('when everything kept was taken but the file cannot be removed, a live report is sent and nothing is sent twice', async (t) => {
  const w = world(t);
  const client = w.start();
  await threeKept(w, client, 'a');
  await w.away(() => client.finish('a', passed));
  await w.away(() => client.events('c', [event('c-1')]));
  const unlock = w.lock('a');
  assert.equal(await client.flush(), true);
  assert.equal(w.inFile('a'), 4);
  assert.equal(client.pending(), 0);
  assert.deepEqual(client.unfinished(), [], 'the finish was taken, though its line is still there');
  await client.events('a', [event('a-late')]);
  await client.finish('a', passed);
  assert.equal(await client.flush(), true);
  assert.deepEqual(w.taken, ['events a a-1', 'events a a-2', 'events a a-3', 'finish a', 'events c c-1', 'events a a-late', 'finish a']);
  assert.ok(w.lines().length >= 3);
  assert.ok(w.lines().every((l) => l === rewriteLine(w, 'a', 'EACCES')));

  unlock();
  assert.equal(await client.flush(), true);
  assert.deepEqual(readdirSync(w.dir), []);
});

test('when the server stops partway, the next flush starts at the first line not taken, and a live report waits', async (t) => {
  const w = world(t);
  const client = w.start();
  await threeKept(w, client, 'a');
  await w.away(() => client.finish('a', passed));
  w.fill('a');
  w.st.answer = (c) => (c.text.includes('"a-2"') ? 503 : null);
  assert.equal(await client.flush(), false);
  assert.deepEqual(w.taken, ['events a a-1']);
  assert.equal(client.pending(), 3);
  assert.deepEqual(client.unfinished(), ['a']);

  w.st.answer = () => 503;
  await client.events('a', [event('a-live')]);
  assert.equal(client.pending(), 4);
  assert.equal(w.inFile('a'), 5);

  w.st.answer = () => null;
  await client.events('a', [event('a-last')]);
  assert.deepEqual(w.taken, ['events a a-1', 'events a a-2', 'events a a-3', 'finish a', 'events a a-live', 'events a a-last']);
});

test('a second client sends the lines that stayed in the file once more, and ends with an empty folder', async (t) => {
  const w = world(t);
  const client = w.start();
  await threeKept(w, client, 'a');
  w.fill('a');
  w.st.answer = failsOn('a-3');
  await client.flush();
  w.free('a');
  w.st.answer = () => null;

  const again = w.start();
  assert.equal(again.pending(), 3);
  assert.equal(await again.flush(), true);
  assert.deepEqual(w.taken, ['events a a-1', 'events a a-2', 'events a a-1', 'events a a-2', 'events a a-3']);
  assert.deepEqual(readdirSync(w.dir), []);
});

test('nothing printed holds the text of a report or the token', async (t) => {
  const w = world(t);
  const client = w.start();
  await threeKept(w, client, 'a');
  await w.away(() => client.log('a', 0, 'private log text\n'));
  w.fill('a');
  w.st.answer = failsOn('a-3');
  await client.flush();
  w.st.answer = () => 503;
  await client.flush();
  assert.equal(w.lines().length, 2);
  for (const line of w.lines()) {
    for (const secret of ['private', 'progress', '"op"', TOKEN, 'Words from']) assert.ok(!line.includes(secret), `a line holds ${secret}`);
  }
});

const ONE = 'first piece\n', THREE = 'third piece é😀\n';

/** Keeps pieces of which the server refuses the second for good, so that what follows is shifted; then a finish, or none. */
async function shiftedLog(w: ReturnType<typeof world>, client: RunnerClient, finish: boolean) {
  await w.away(async () => {
    let offset = 0;
    for (const piece of [ONE, 'ab', THREE]) offset += await client.log('a', offset, piece);
    if (finish) await client.finish('a', passed);
  });
  w.st.answer = (c) => (c.text === 'ab' ? 413 : null);
  return Buffer.byteLength(`${ONE}ab${THREE}`);
}

test('a shifted log keeps its shift while its lines are in the file, so a restart does not double its text', async (t) => {
  const w = world(t);
  const client = w.start();
  await shiftedLog(w, client, true);
  const unlock = w.lock('a');
  assert.equal(await client.flush(), true);
  assert.equal(w.log('a'), `${ONE}${NOTE}${THREE}`);
  assert.deepEqual(w.shifted(), ['a'], 'the finish was taken, but the log pieces are still in the file');

  unlock();
  w.st.answer = () => null;
  assert.equal(await w.start().flush(), true);
  assert.equal(w.log('a'), `${ONE}${NOTE}${THREE}`);
  assert.deepEqual(readdirSync(w.dir), []);
});

test('a shift is forgotten by the rewrite that works, also when the finish was a live one', async (t) => {
  const w = world(t);
  const client = w.start();
  const end = await shiftedLog(w, client, false);
  const unlock = w.lock('a');
  await client.finish('a', passed);
  assert.equal(w.log('a'), `${ONE}${NOTE}${THREE}`);
  assert.equal(w.inFile('a'), 3);
  assert.deepEqual(w.shifted(), ['a']);
  await client.log('a', end, 'live piece\n');
  assert.equal(w.log('a'), `${ONE}${NOTE}${THREE}live piece\n`);

  unlock();
  assert.equal(await client.flush(), true);
  assert.deepEqual(readdirSync(w.dir), []);
});

test('a report that can neither be sent nor kept is still thrown', async (t) => {
  const w = world(t);
  const client = w.start();
  t.mock.method(fs, 'appendFileSync', () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); });
  syncBuiltinESMExports();
  w.st.answer = () => 503;
  await assert.rejects(client.finish('a', passed), { code: 'ENOSPC' });
});
