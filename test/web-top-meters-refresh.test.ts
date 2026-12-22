// The top bar drops its reset text and used-up sentence when the reset time passes, and reads the meters again.
process.env.TZ = 'UTC';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');

type Answer = () => Response | object;

async function bar(t: TestContext, answer: Answer) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/meters', answer);
  await act(async () => markStale());
  await m.settle();
  return m;
}
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!;
const live = (m: Mounted) => find(m.box, (n) => n.getAttribute?.('data-pick') === 'the week used-up sentence');
const wait = async (m: Mounted, ms: number) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); await m.settle(); };
const until = async (m: { settle: () => Promise<unknown> }, cond: () => boolean, maxMs = 6000) => { const end = Date.now() + maxMs; while (!cond() && Date.now() < end) { await act(async () => { await new Promise((r) => setTimeout(r, 50)); }); await m.settle(); } };

test('after the reset time passes the reset text and used-up sentence go away and the meters are read again', async (t) => {
  let calls = 0;
  const m = await bar(t, () => {
    calls++;
    return calls === 1
      ? { week: { usedPct: 100, resetsAt: Date.now() + 2000 }, fiveHour: null }
      : { week: { usedPct: 3, resetsAt: Date.now() + 7 * 86_400_000 }, fiveHour: null };
  });
  assert.ok(header(m).textContent.includes('resets '));
  assert.ok(live(m)!.textContent.startsWith('The week is used up. Work starts again'));
  const before = calls;
  await until(m, () => calls > before);
  assert.ok(calls > before);
  assert.ok(header(m).textContent.includes('Week 3%'));
  assert.ok(live(m));
  assert.equal(live(m)!.textContent, '');
});

test('when the server has no new figure the stale reset text still goes away', async (t) => {
  const t0 = Date.now();
  const m = await bar(t, () => ({ week: { usedPct: 50, resetsAt: t0 + 2000 }, fiveHour: null }));
  await until(m, () => !header(m).textContent.includes('resets'));
  assert.ok(header(m).textContent.includes('Week 50%'));
  assert.equal(header(m).textContent.includes('resets'), false);
});

test('a reset 30 days away makes no second read soon (the delay is capped)', async (t) => {
  let calls = 0;
  const m = await bar(t, () => { calls++; return { week: { usedPct: 10, resetsAt: Date.now() + 30 * 86_400_000 }, fiveHour: null }; });
  const before = calls;
  await wait(m, 300);
  assert.equal(calls, before);
});
