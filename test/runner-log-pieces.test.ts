// A job log bigger than one piece is sent in pieces of at most MAX_LOG_CHUNK bytes, in order, none lost.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerClient } from '../runner/client.ts';
import { MAX_LOG_CHUNK } from '../shared/runner-api.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { setup } from './helpers/server.ts';
import { seedProject } from './helpers/engine.ts';

interface Call { offset: number; body: Buffer }
function fakeServer() {
  const calls: Call[] = [];
  const state = { down: false };
  const fetchFn = (async (url: string, init: RequestInit) => {
    if (state.down) throw new Error('offline');
    const body = Buffer.from(init.body as string);
    if (body.length > MAX_LOG_CHUNK) return new Response(JSON.stringify({ error: 'too big' }), { status: 413 });
    calls.push({ offset: Number(new URL(url).searchParams.get('offset')), body });
    return new Response(JSON.stringify({ ok: true, size: 0 }), { status: 200 });
  }) as unknown as typeof fetch;
  const spoolDir = join(mkdtempSync(join(tmpdir(), 'pieces-')), 'spool');
  const client = new RunnerClient({ baseUrl: 'http://s', token: 't', spoolDir, fetch: fetchFn });
  return { calls, state, client };
}
function checkPieces(calls: Call[], text: string, start = 0) {
  let at = start;
  for (const c of calls) {
    assert.ok(c.body.length <= MAX_LOG_CHUNK, 'a piece is within the limit');
    assert.equal(c.offset, at, 'offsets are contiguous byte counts');
    assert.ok(!c.body.toString().includes('\ufffd'), 'no character was cut');
    at += c.body.length;
  }
  assert.equal(Buffer.concat(calls.map((c) => c.body)).toString(), text, 'the pieces join back into the text');
}

test('a 2.5 MB log goes in pieces within the limit, in order, and joins back whole', async () => {
  const f = fakeServer();
  const text = 'abcdefghi\n'.repeat(262144); // 2.5 MiB
  await f.client.log('j', 0, text);
  assert.equal(f.calls.length, 3);
  checkPieces(f.calls, text);
});

test('offsets count bytes, and no multi-byte character is cut at the 1 MiB mark', async () => {
  for (const mark of ['é', '😀']) {
    for (const pad of [0, 1, 2, 3]) {
      const f = fakeServer();
      const text = `${'a'.repeat(MAX_LOG_CHUNK - pad)}${mark.repeat(3)}${'b'.repeat(MAX_LOG_CHUNK)}end\n`;
      await f.client.log('j', 100, text);
      assert.ok(f.calls.length >= 2);
      checkPieces(f.calls, text, 100);
    }
  }
});

test('text that fits is one call at the given offset, a piece of exactly the limit too, and empty text none', async () => {
  const f = fakeServer();
  await f.client.log('j', 7, 'hello\n');
  assert.deepEqual(f.calls.map((c) => c.offset), [7]);
  await f.client.log('j', 0, '');
  assert.equal(f.calls.length, 1);
  const g = fakeServer();
  await g.client.log('j', 0, 'x'.repeat(MAX_LOG_CHUNK));
  assert.equal(g.calls.length, 1);
});

test('while the server is away every piece is kept, and sent in order when it is back', async () => {
  const f = fakeServer();
  const text = 'é'.repeat(700000) + '😀'.repeat(300000) + 'end\n';
  f.state.down = true;
  await f.client.log('j', 0, text);
  assert.equal(f.calls.length, 0);
  assert.ok(f.client.pending() >= 2, 'every piece is spooled');
  f.state.down = false;
  assert.equal(await f.client.flush(), true);
  assert.equal(f.client.pending(), 0, 'the spool is empty');
  checkPieces(f.calls, text);
});

test('a refusal for good stops the remaining pieces and is thrown', async () => {
  const calls: number[] = [];
  const fetchFn = (async (url: string) => { calls.push(1); return new Response(JSON.stringify({ error: 'gone' }), { status: 404 }); }) as unknown as typeof fetch;
  const client = new RunnerClient({ baseUrl: 'http://s', token: 't', spoolDir: join(mkdtempSync(join(tmpdir(), 'pieces-')), 'spool'), fetch: fetchFn });
  await assert.rejects(client.log('j', 0, 'a'.repeat(MAX_LOG_CHUNK * 3)), /gone/);
  assert.equal(calls.length, 1);
});

test('against the real server a 2.5 MB log arrives whole, and the limit is exact', async (t) => {
  const s = setup(); t.after(s.close);
  const { code } = createJoinCode(s.db);
  const joined = (await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name: 'L', cores: 4 } }))).json;
  seedProject(s.db, joined.machine_id);
  const job = (await s.withToken(joined.token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 })).json.job;
  const fetchFn = ((url: string, init: RequestInit) => s.app.request(String(url).replace('http://server', ''), {
    method: init.method, headers: { ...(init.headers as Record<string, string>), 'x-forwarded-for': '192.168.1.5' }, body: init.body as string,
  })) as unknown as typeof fetch;
  const client = new RunnerClient({ baseUrl: 'http://server', token: joined.token, spoolDir: join(s.dir, 'spool'), fetch: fetchFn });
  const text = ('é'.repeat(49) + '\n').repeat(26000); // about 2.5 MB
  assert.ok(Buffer.byteLength(text) > 2.4 * 1024 * 1024);
  await client.log(job.id, 0, text);
  const file = join(s.dir, 'logs', job.id, 'job.log');
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, 'utf8'), text);

  const put = (offset: number, size: number) => s.app.request(`/api/runner/jobs/${job.id}/log?offset=${offset}`, {
    method: 'PUT', headers: { authorization: `Bearer ${joined.token}`, 'content-type': 'text/plain; charset=utf-8', 'x-forwarded-for': '192.168.1.5' }, body: 'z'.repeat(size),
  });
  const size = Buffer.byteLength(text);
  assert.equal((await put(size, MAX_LOG_CHUNK)).status, 200);
  assert.equal((await put(size + MAX_LOG_CHUNK, MAX_LOG_CHUNK + 1)).status, 413);
});
