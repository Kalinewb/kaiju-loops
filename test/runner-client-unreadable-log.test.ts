// A job's log is what the owner and the next try read to see what went wrong. While the job's kept file cannot be read,
// new log text waits behind it, so that the server never takes the text in that file for lost. A real server, and its real
// log files. A folder where the kept file would be is used where it can be, because file rights do not stop root.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { RunnerClient } from '../runner/client.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { words } from '../shared/words.ts';
import { tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOTE = `${words('log_part_refused').plain}\n`;
/** A job of the same machine besides the claimed one. */
const OTHER = 'other-job';

async function world(t: test.TestContext) {
  const s = setup();
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = tempDir('vibmngr-unreadable-log-');
  const said = t.mock.method(console, 'error', () => {});
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true }); s.close();
  });
  const joined = await RunnerClient.join(url, { code: createJoinCode(s.db).code, name: 'Test laptop' });
  seedProject(s.db, joined.machine_id, { repoUrl: 'file:///nowhere', body: 'Make built.txt.' });
  const st = { away: false };
  const fetchFn: typeof fetch = async (input, init) => (st.away ? new Response('', { status: 503 }) : fetch(input, init));
  const start = () => new RunnerClient({ baseUrl: url, token: joined.token, spoolDir: dir, fetch: fetchFn });
  const client = start();
  await client.hello({ version: 'test', os: 'linux', cores: 1, mem_mb: 1, providers: [{ kind: 'fake', ok: true, tech: '', plain: '', edits: true }], in_flight: [] });
  const claimed = await client.claim({ free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(claimed.job);
  const job = claimed.job.id;
  s.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, state, created_at) VALUES (?, 'role', 'p1', ?, 'leased', 0)").run(OTHER, joined.machine_id);

  /** What the server's log of a job holds. */
  const log = (id = job) => {
    const file = join(s.dir, 'logs', id, 'job.log');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  };
  const file = join(dir, `${job}.jsonl`);
  const aside = `${file}.aside`;
  const stateFile = join(dir, 'state.json');

  /** Sends the job's log text piece by piece, as the runner does: each at the offset where the last one ended. */
  let offset = 0;
  const write = async (to: RunnerClient, ...pieces: string[]) => {
    for (const piece of pieces) offset += await to.log(job, offset, piece);
  };
  /** Keeps pieces in the job's file while the server is away. */
  const keep = async (...pieces: string[]) => {
    st.away = true;
    await write(client, ...pieces);
    st.away = false;
  };
  /** The file can be neither read nor added to: a folder is in its place. */
  const block = () => { renameSync(file, aside); mkdirSync(file); };
  const unblock = () => { rmSync(file, { recursive: true }); renameSync(aside, file); };
  /** Reading the job's file fails, but lines can still be added to it. Returns what lets it be read again. */
  const failRead = () => {
    const realRead = fs.readFileSync, realOpen = fs.openSync;
    const fail = () => { throw Object.assign(new Error('EACCES: cannot read'), { code: 'EACCES' }); };
    const reads = t.mock.method(fs, 'readFileSync', ((path: any, options?: any) => (path === file ? fail() : realRead(path, options))) as typeof fs.readFileSync);
    const opens = t.mock.method(fs, 'openSync', ((path: any, flags?: any, mode?: any) => (path === file && flags === 'r' ? fail() : realOpen(path, flags, mode))) as typeof fs.openSync);
    syncBuiltinESMExports();
    return () => { reads.mock.restore(); opens.mock.restore(); syncBuiltinESMExports(); };
  };
  /** Adding to the job's file fails, as on a full disk. Returns what lets it work again. */
  const failAdd = () => {
    const real = fs.appendFileSync;
    const mock = t.mock.method(fs, 'appendFileSync', ((path: any, data: any, options?: any) => {
      if (path === file) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      real(path, data, options);
    }) as typeof fs.appendFileSync);
    syncBuiltinESMExports();
    return () => { mock.mock.restore(); syncBuiltinESMExports(); };
  };
  const lines = () => said.mock.calls.map((c) => c.arguments.join(' '));
  return { s, st, client, start, job, log, file, stateFile, write, keep, block, unblock, failRead, failAdd, lines };
}

test('pieces sent while the kept file cannot be read are added to it, and the log arrives whole', async (t) => {
  const w = await world(t);
  await w.keep('one\n', 'two\n');
  const restore = w.failRead();
  await w.write(w.client, 'three\n', 'four\n');
  assert.equal(w.log(), '', 'nothing goes past the text in the file');
  assert.equal(await w.client.flush(), false);
  restore();
  assert.equal(w.client.pending(), 4);
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log(), 'one\ntwo\nthree\nfour\n');
  assert.deepEqual(w.lines().filter((line) => line.includes('three')), [], 'nothing printed holds log text');
});

test('pieces that cannot be added to the file either wait in memory, and the log arrives whole', async (t) => {
  const w = await world(t);
  await w.keep('one\n', 'two\n');
  w.block();
  await w.write(w.client, 'three\n', 'four ü\n');
  assert.equal(w.log(), '');
  assert.equal(w.client.pending(), 2);
  assert.equal(await w.client.flush(), false);
  assert.ok(!readFileSync(w.stateFile, 'utf8').includes('three'), 'no log text in state.json');
  w.unblock();
  await w.write(w.client, 'five\n'); // the next piece finds the file readable again
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log(), 'one\ntwo\nthree\nfour ü\nfive\n');
  assert.equal(w.client.pending(), 0);
  assert.equal(existsSync(w.stateFile), false);
  assert.equal(w.lines().filter((line) => line.startsWith('Could not add to')).length, 1, w.lines().join('\n'));
});

test('held pieces go into the file as soon as it takes them, so a restart while the server is away keeps them', async (t) => {
  const w = await world(t);
  await w.keep('one\n');
  w.block();
  await w.write(w.client, 'two\n');
  w.unblock();
  w.st.away = true;
  assert.equal(await w.client.flush(), false);
  w.st.away = false;
  assert.equal(await w.start().flush(), true); // a restart
  assert.equal(w.log(), 'one\ntwo\n');
});

test('pieces in memory follow the pieces of a file that can be read but not added to', async (t) => {
  const w = await world(t);
  await w.keep('one\n');
  const readAgain = w.failRead();
  const addAgain = w.failAdd();
  await w.write(w.client, 'two\n', 'three\n');
  readAgain();
  assert.equal(await w.client.flush(), true);
  addAgain();
  assert.equal(w.log(), 'one\ntwo\nthree\n');
  assert.equal(w.client.pending(), 0);
});

test('the finish of the job arrives while the file cannot be read, and the log follows when it can', async (t) => {
  const w = await world(t);
  await w.keep('one\n');
  w.block();
  await w.write(w.client, 'two\n');
  await w.client.finish(w.job, { error: 'The computer could not run it.' });
  assert.notEqual(one<{ state: string }>(w.s.db, 'SELECT state FROM jobs WHERE id=?', w.job).state, 'leased');
  assert.equal(w.log(), '');
  w.unblock();
  assert.equal(await w.client.flush(), true);
  assert.equal(w.log(), 'one\ntwo\n');
  assert.equal(existsSync(w.stateFile), false);
});

test('the log of another job is not held up', async (t) => {
  const w = await world(t);
  await w.keep('one\n');
  w.block();
  await w.write(w.client, 'two\n');
  await w.client.log(OTHER, 0, 'other\n');
  assert.equal(w.log(OTHER), 'other\n');
  w.st.away = true;
  await w.client.log(OTHER, 6, 'kept\n');
  w.st.away = false;
  assert.equal(await w.client.flush(), false);
  assert.equal(w.log(OTHER), 'other\nkept\n');
  assert.equal(w.log(), '');
});

test('past the memory limit the oldest held text gives way to the note, once, and later text follows it', async (t) => {
  const w = await world(t);
  await w.keep('first\n');
  w.block();
  // 22 pieces of a million bytes: 20 of them fit in the 20 MB that a job's log may have.
  const pieces = Array.from({ length: 22 }, (_, i) => String.fromCharCode(97 + i).repeat(1_000_000));
  await w.write(w.client, ...pieces);
  assert.equal(w.client.pending(), 20);
  w.unblock();
  assert.equal(await w.client.flush(), true);
  await w.write(w.client, 'last\n');
  const expected = `first\n${NOTE}${pieces.slice(2).join('')}last\n`;
  assert.equal(w.log().length, expected.length);
  assert.ok(w.log() === expected, 'the note is where the two oldest pieces were, and all later text follows it');
});

test('text held in memory when the runner stops is said to be lost, once', async (t) => {
  const w = await world(t);
  await w.keep('one\n');
  w.block();
  await w.write(w.client, 'two\n');
  const restarted = w.start();
  assert.equal(await restarted.flush(), false);
  assert.equal(w.log(), '');
  w.unblock();
  assert.equal(await w.start().flush(), true); // and once more, before the file could be read
  assert.equal(w.log(), `one\n${NOTE}`);
  assert.equal(await w.start().flush(), true);
  assert.equal(w.log(), `one\n${NOTE}`);
  assert.equal(existsSync(w.stateFile), false);
});
