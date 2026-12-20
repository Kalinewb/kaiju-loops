import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiTokens } from '../server/auth.ts';
import { Hub } from '../server/stream.ts';
import { frames, setup } from './helpers/server.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('the stream needs a login', async (t) => {
  const s = setup(); t.after(s.close);
  assert.equal((await s.call('GET', '/api/stream')).status, 401);
});

test('a message published while a reader is connected reaches it, with a rising id', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const res = await s.open('/api/stream');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const reader = frames(res);
  t.after(() => reader.close());
  assert.equal((await reader.next()).comment, 'open');
  s.hub.publish({ topic: 'tasks', project: 'N' });
  s.hub.publish({ topic: 'questions' });
  const a = await reader.message(), b = await reader.message();
  assert.deepEqual(a.message, { topic: 'tasks', project: 'N' });
  assert.deepEqual(b.message, { topic: 'questions' });
  assert.ok(b.id > a.id);
});

test('a new reader hears nothing of what happened before it came', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  s.hub.publish({ topic: 'tasks' });
  const reader = frames(await s.open('/api/stream'));
  t.after(() => reader.close());
  await reader.next();
  s.hub.publish({ topic: 'loops' });
  assert.deepEqual((await reader.message()).message, { topic: 'loops' });
});

test('a reader that reconnects with Last-Event-ID gets what it missed, in order, then what comes next', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const first = s.hub.publish({ topic: 'tasks' });
  s.hub.publish({ topic: 'events' });
  s.hub.publish({ topic: 'machines', project: 'N' });
  const reader = frames(await s.open('/api/stream', { 'last-event-id': String(first) }));
  t.after(() => reader.close());
  const a = await reader.message(), b = await reader.message();
  assert.deepEqual([a.message, b.message], [{ topic: 'events' }, { topic: 'machines', project: 'N' }]);
  assert.equal(a.id, first + 1);
  s.hub.publish({ topic: 'plan' });
  assert.deepEqual((await reader.message()).message, { topic: 'plan' });
});

test('a reader that is up to date hears nothing old', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const last = s.hub.publish({ topic: 'tasks' });
  const reader = frames(await s.open(`/api/stream?lastEventId=${last}`));
  t.after(() => reader.close());
  await reader.next();
  s.hub.publish({ topic: 'prefs' });
  assert.deepEqual((await reader.message()).message, { topic: 'prefs' });
});

test('a reader that missed more than the backlog holds is told that everything changed', async (t) => {
  const s = setup({ backlog: 3 }); t.after(s.close);
  await s.login();
  const last = s.hub.publish({ topic: 'tasks' });
  for (let i = 0; i < 5; i++) s.hub.publish({ topic: 'tasks' });
  const reader = frames(await s.open('/api/stream', { 'last-event-id': String(last) }));
  t.after(() => reader.close());
  const topics = new Set<string>();
  for (let i = 0; i < 8; i++) topics.add((await reader.message().then((m) => m.message as { topic: string })).topic);
  assert.deepEqual(topics, new Set(['tasks', 'questions', 'events', 'loops', 'machines', 'providers', 'plan', 'prefs']));
});

test('a keep-alive comment arrives while nothing happens', async (t) => {
  const s = setup({ keepaliveMs: 20 }); t.after(s.close);
  await s.login();
  const reader = frames(await s.open('/api/stream'));
  t.after(() => reader.close());
  assert.equal((await reader.next()).comment, 'open');
  assert.equal((await reader.next()).comment, 'keepalive');
  assert.equal((await reader.next()).comment, 'keepalive');
});

test('the keep-alive is every 25 seconds unless told otherwise', () => {
  assert.equal(new Hub().keepaliveMs, 25_000);
});

test('a reader that hangs up is forgotten', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const reader = frames(await s.open('/api/stream'));
  await reader.next();
  assert.equal(s.hub.readerCount, 1);
  await reader.close();
  await wait(30);
  assert.equal(s.hub.readerCount, 0);
  s.hub.publish({ topic: 'tasks' }); // nobody is listening, nothing breaks
});

test('several readers each get every message', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const a = frames(await s.open('/api/stream')), b = frames(await s.open('/api/stream'));
  t.after(() => { void a.close(); void b.close(); });
  await a.next(); await b.next();
  s.hub.publish({ topic: 'providers' });
  assert.deepEqual((await a.message()).message, { topic: 'providers' });
  assert.deepEqual((await b.message()).message, { topic: 'providers' });
});

test('a read token may listen, a machine token may not', async (t) => {
  const s = setup(); t.after(s.close);
  const read = await s.makeToken('read');
  const res = await s.raw('/api/stream', { headers: { authorization: `Bearer ${read}` } });
  assert.equal(res.status, 200);
  const reader = frames(res);
  t.after(() => reader.close());
  await reader.next();
  s.hub.publish({ topic: 'loops' });
  assert.deepEqual((await reader.message()).message, { topic: 'loops' });
  s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1', 'Laptop')").run();
  const machine = new ApiTokens(s.db).create('Laptop', 'runner', 'm1').token;
  assert.equal((await s.raw('/api/stream', { headers: { authorization: `Bearer ${machine}` } })).status, 403);
});

test('the hub: ids rise, the backlog is short, and since() says what was missed', () => {
  const hub = new Hub({ backlog: 3, firstId: 10 });
  const ids = [1, 2, 3, 4, 5].map(() => hub.publish({ topic: 'tasks' }));
  assert.deepEqual(ids, [11, 12, 13, 14, 15]);
  assert.deepEqual(hub.since(13).map((e) => e.id), [14, 15]);
  assert.deepEqual(hub.since(15), []);
  assert.deepEqual(hub.since(99), []); // from the future: nothing missed
  const everything = hub.since(11);
  assert.equal(everything.length, 8, 'missed more than the backlog: every topic, once');
  assert.ok(everything.every((e) => e.id === 15));
  assert.deepEqual(new Set(everything.map((e) => e.message.topic)), new Set(['tasks', 'questions', 'events', 'loops', 'machines', 'providers', 'plan', 'prefs']));
});

test('ids keep rising when the server starts again', () => {
  const before = new Hub();
  const a = before.publish({ topic: 'tasks' });
  const later = new Hub({ firstId: Date.now() + 1 });
  assert.ok(later.publish({ topic: 'tasks' }) > a);
});
