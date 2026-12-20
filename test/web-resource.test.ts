// The stream and the resource cache: topics mark entries stale, a drop falls back to asking every 30 s.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createElement, eventSources, mount } from './helpers/web-harness.ts';

const { useResource } = await import('../web/src/lib/resource.ts');
const { openStream, closeStream, POLL_MS } = await import('../web/src/lib/stream.ts');

function Show({ url, topics }: { url: string; topics: ('tasks' | 'loops')[] }) {
  const r = useResource<{ n: number }[]>(url, topics);
  return createElement('p', null, r.state === 'ready' ? `ready ${r.data!.map((x) => x.n).join(',')}` : r.state === 'error' ? `error: ${r.error}` : r.state);
}
const send = (data: unknown) => act(async () => { eventSources[0].onmessage!({ data: JSON.stringify(data) }); });

test('a resource is loading, then ready, then read again when its topic is announced (and not for another topic)', async (t) => {
  let n = 0;
  const m = await mount(t, () => createElement(Show, { url: '/api/now', topics: ['tasks'] }), { me: null });
  m.net.on('GET /api/now', () => [{ n: ++n }]);
  openStream();
  await act(async () => { eventSources[0].onopen!({}); }); // opening reads everything again, for what was missed
  await m.settle();
  assert.match(m.view(), /ready \d/);
  const base = n;
  await send({ topic: 'loops' });
  await m.settle();
  assert.equal(n, base, 'another topic leaves it alone');
  await send({ topic: 'tasks', project: 'N' });
  await m.settle();
  assert.equal(n, base + 1);
  assert.equal(m.view(), `ready ${n}`);
  closeStream();
});

test('a failed read is "error" in the server\'s words, and an empty answer is "empty"', async (t) => {
  const { refreshAll } = await import('../web/src/lib/resource.ts');
  const m = await mount(t, () => createElement(Show, { url: '/api/later', topics: [] }), { me: null });
  assert.equal(m.view(), 'error: Not found');
  m.net.on('GET /api/later', () => []);
  await act(async () => refreshAll());
  await m.settle();
  assert.equal(m.view(), 'empty');
});

test('while the stream is down the app asks again every 30 s, and stops when it is back', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  await mount(t, () => createElement('div'), { me: null });
  const asked: unknown[] = [];
  const { onStream } = await import('../web/src/lib/stream.ts');
  const stop = onStream((m) => asked.push(m));
  openStream();
  eventSources[0].onerror!({});
  t.mock.timers.tick(POLL_MS * 2);
  assert.equal(asked.length, 2);
  eventSources[0].onopen!({});
  const afterOpen = asked.length; // coming back reads everything once
  t.mock.timers.tick(POLL_MS * 3);
  assert.equal(asked.length, afterOpen);
  stop(); closeStream();
});
