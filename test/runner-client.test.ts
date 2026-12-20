import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError, RunnerClient, Unreachable } from '../runner/client.ts';
import type { RunnerEvent } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

interface Call { method: string; url: string; body: string; auth?: string }

/** A server that can be switched off and that answers like the real one for the calls the client makes. */
function fakeServer() {
  const calls: Call[] = [];
  const st = { up: true, status: 200, replies: new Map<string, () => Response>() };
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input); const headers = new Headers(init?.headers);
    calls.push({ method: init?.method ?? 'GET', url: url.replace('http://server', ''), body: String(init?.body ?? ''), auth: headers.get('authorization') ?? undefined });
    if (!st.up) throw new TypeError('fetch failed');
    const custom = [...st.replies].find(([k]) => url.includes(k));
    if (custom) return custom[1]();
    return new Response(JSON.stringify(st.status === 200 ? { ok: true, stored: 1, size: 1, ignored: false } : { error: 'Plain words.' }), { status: st.status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, st, fetchFn };
}
const ev = (text: string): RunnerEvent => ({ id: crypto.randomUUID(), kind: 'progress', data: { text } });
function world() {
  const dir = tempDir('vibmngr-spool-'); const s = fakeServer();
  const client = new RunnerClient({ baseUrl: 'http://server/', token: 'vmr_secret-token-value-0123456789', spoolDir: join(dir, 'spool'), fetch: s.fetchFn, timeoutMs: 1000 });
  return { dir, s, client, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a call goes to the server with the token as a header, and nothing is kept when it works', async (t) => {
  const w = world(); t.after(w.close);
  await w.client.events('j1', [ev('x')]);
  assert.equal(w.s.calls.length, 1);
  assert.equal(w.s.calls[0].url, '/api/runner/jobs/j1/events'); assert.equal(w.s.calls[0].auth, 'Bearer vmr_secret-token-value-0123456789');
  assert.equal(existsSync(join(w.dir, 'spool')), false); assert.equal(w.client.pending(), 0);
});

test('while the server is away, reports are kept in spool/<job>.jsonl; the token is never written there', async (t) => {
  const w = world(); t.after(w.close);
  w.s.st.up = false;
  await w.client.events('j1', [ev('a')]);
  await w.client.log('j1', 0, 'text\n');
  await w.client.finish('j1', { result: { outcome: 'passed' } });
  assert.equal(w.client.pending(), 3);
  assert.deepEqual(readdirSync(join(w.dir, 'spool')), ['j1.jsonl']);
  assert.ok(!readFileSync(join(w.dir, 'spool', 'j1.jsonl'), 'utf8').includes('vmr_'));
});

test('when the server is back, the spool is sent in order before anything newer, then removed', async (t) => {
  const w = world(); t.after(w.close);
  w.s.st.up = false;
  await w.client.events('j1', [ev('first')]);
  await w.client.log('j1', 0, 'log text');
  await w.client.finish('j1', { result: { outcome: 'passed' } });
  await w.client.events('j2', [ev('other job')]);
  w.s.calls.length = 0; w.s.st.up = true;
  await w.client.events('j3', [ev('new')]);
  const order = w.s.calls.map((c) => `${c.method} ${c.url.split('?')[0].replace('/api/runner/jobs/', '')}`);
  assert.deepEqual(order, ['POST j1/events', 'PUT j1/log', 'POST j1/finish', 'POST j2/events', 'POST j3/events']);
  assert.equal(w.s.calls[1].url, '/api/runner/jobs/j1/log?offset=0'); assert.equal(w.s.calls[1].body, 'log text');
  assert.equal(w.client.pending(), 0); assert.deepEqual(readdirSync(join(w.dir, 'spool')), []);
});

test('if the server goes away again half way, what was not sent is kept, in order', async (t) => {
  const w = world(); t.after(w.close);
  w.s.st.up = false;
  for (const n of ['a', 'b', 'c']) await w.client.events('j1', [ev(n)]);
  let served = 0;
  w.s.st.replies.set('/events', () => { if (++served > 1) throw new TypeError('fetch failed'); return new Response('{"ok":true}', { status: 200 }); });
  w.s.st.up = true;
  assert.equal(await w.client.flush(), false);
  assert.equal(w.client.pending(), 2);
  const rest = readFileSync(join(w.dir, 'spool', 'j1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).events[0].data.text);
  assert.deepEqual(rest, ['b', 'c']);
  w.s.st.replies.clear();
  assert.equal(await w.client.flush(), true);
});

test('a new report waits its turn behind the spool even when the server answers again', async (t) => {
  const w = world(); t.after(w.close);
  w.s.st.up = false; await w.client.events('j1', [ev('old')]);
  w.s.st.up = true; w.s.st.replies.set('/events', () => { throw new TypeError('fetch failed'); });
  await w.client.events('j1', [ev('new')]);
  assert.equal(w.client.pending(), 2, 'the new one is kept behind the old one');
});

test('a report the server will never accept is dropped, so it cannot block the ones behind it; a refused token stops and keeps everything', async (t) => {
  const w = world(); t.after(w.close);
  w.s.st.up = false;
  await w.client.events('gone', [ev('x')]); await w.client.events('j2', [ev('y')]);
  w.s.st.up = true; w.s.st.replies.set('/gone/', () => new Response('{"error":"This job is not one of this machine\'s jobs."}', { status: 404 }));
  assert.equal(await w.client.flush(), true);
  assert.deepEqual(w.s.calls.filter((c) => c.url.includes('/j2/')).length, 1);
  assert.equal(w.client.pending(), 0);
  w.s.st.up = false; await w.client.events('j9', [ev('z')]);
  w.s.st.up = true; w.s.st.replies.set('/j9/', () => new Response('{"error":"This access token is not valid."}', { status: 401 }));
  assert.equal(await w.client.flush(), false);
  assert.equal(w.client.pending(), 1, 'kept for when a new token exists');
});

test('claim, hello and heartbeat are not spooled: the caller hears that the server is away', async (t) => {
  const w = world(); t.after(w.close);
  w.s.st.up = false;
  await assert.rejects(w.client.claim({ free_engineer_slots: 1, free_test_slots: 1 }), Unreachable);
  await assert.rejects(w.client.heartbeat([]), Unreachable);
  assert.equal(existsSync(join(w.dir, 'spool')), false);
  w.s.st.up = true; w.s.st.status = 503;
  await assert.rejects(w.client.heartbeat([]), Unreachable, 'a server that is starting up counts as away');
});

test('a refusal comes back with the server\'s plain words, and a live report is not spooled for it', async (t) => {
  const w = world(); t.after(w.close);
  w.s.st.status = 400;
  await assert.rejects(w.client.finish('j1', { error: 'x' }), (e: unknown) => e instanceof ApiError && e.status === 400 && e.message === 'Plain words.');
  assert.equal(w.client.pending(), 0);
});

test('an empty list of events or an empty log sends nothing', async (t) => {
  const w = world(); t.after(w.close);
  await w.client.events('j1', []); await w.client.log('j1', 0, '');
  assert.equal(w.s.calls.length, 0);
});

test('joining needs no token and returns what the server made', async (t) => {
  const s = fakeServer();
  s.st.replies.set('/api/runner/join', () => new Response('{"machine_id":"m1","token":"vmr_x"}', { status: 201 }));
  const r = await RunnerClient.join('http://server', { code: 'vmj_code', name: 'Laptop' }, s.fetchFn);
  assert.deepEqual(r, { machine_id: 'm1', token: 'vmr_x' });
  assert.equal(s.calls[0].auth, undefined);
});
