// The usage meters in the top bar: both windows, rounding and limits, a missing window, nothing at all when there is
// nothing to show, and a new figure after the stream announces events.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, json, mount } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

type Answer = () => Response | object;
const m1 = (usedPct: number) => ({ usedPct, resetsAt: null });

async function bar(t: TestContext, answer: Answer) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/meters', answer);
  await act(async () => markStale());
  await m.settle();
  return m;
}
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!;
const bars = (m: Mounted) => (header(m).all() as Node_[]).filter((n) => n.attributes.role === 'progressbar');
const now = (m: Mounted) => bars(m).map((b) => b.attributes['aria-valuenow']);
const nothing = (m: Mounted) => {
  assert.equal(bars(m).length, 0);
  assert.equal(header(m).textContent.includes('%'), false);
};

test('with both windows the header holds Week then 5-hour with their bars', async (t) => {
  const m = await bar(t, () => ({ week: m1(66), fiveHour: m1(42) }));
  const text = header(m).textContent;
  assert.ok(text.includes('Week 66%'));
  assert.ok(text.includes('5-hour 42%'));
  assert.ok(text.indexOf('Week 66%') < text.indexOf('5-hour 42%'));
  assert.deepEqual(now(m).map(String), ['66', '42']);
});

test('a figure is rounded and kept between 0 and 100', async (t) => {
  const m = await bar(t, () => ({ week: m1(66.4), fiveHour: m1(120) }));
  assert.deepEqual(now(m).map(String), ['66', '100']);
  assert.ok(header(m).textContent.includes('Week 66%'));
  assert.ok(header(m).textContent.includes('5-hour 100%'));
});

test('with only the week there is no 5-hour text', async (t) => {
  const m = await bar(t, () => ({ week: m1(66), fiveHour: null }));
  assert.ok(header(m).textContent.includes('Week 66%'));
  assert.equal(header(m).textContent.includes('5-hour'), false);
  assert.equal(bars(m).length, 1);
});

test('with both null, a 404 or a 500 nothing is drawn', async (t) => {
  nothing(await bar(t, () => ({ week: null, fiveHour: null })));
  nothing(await bar(t, () => json(404, {})));
  nothing(await bar(t, () => json(500, { error: 'broken' })));
});

test('after an events message the route is read again and the new figure shows', async (t) => {
  let week = 10;
  const m = await bar(t, () => ({ week: m1(week), fiveHour: null }));
  assert.ok(header(m).textContent.includes('Week 10%'));
  const reads = () => m.net.sent.filter((s) => s.path === '/api/meters').length;
  const before = reads();
  week = 77;
  openStream();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'events' }) }); });
  await m.settle();
  assert.ok(reads() > before);
  assert.ok(header(m).textContent.includes('Week 77%'));
});
