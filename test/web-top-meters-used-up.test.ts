// The top bar says in plain words when the week is used up, and when it starts again.
process.env.TZ = 'UTC';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { resetLine } from '../shared/meter-reset.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');

type Answer = () => Response | object;
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!;
const region = (m: Mounted) => find(header(m), (n) => n.attributes['aria-live'] === 'polite') as Node_ | undefined;
const bars = (m: Mounted) => (header(m).all() as Node_[]).filter((n) => n.attributes.role === 'progressbar');

async function open(t: TestContext) {
  return mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
}
async function answer(m: Mounted, a: Answer) {
  m.net.on('GET /api/meters', a);
  await act(async () => markStale());
  await m.settle();
}
const week = (usedPct: number, resetsAt: number | null) => () => ({ week: { usedPct, resetsAt }, fiveHour: null });
const later = () => Date.now() + 3 * 86_400_000;

test('at 99% there is no sentence', async (t) => {
  const m = await open(t);
  await answer(m, week(99, later()));
  assert.equal(header(m).textContent.includes('used up'), false);
  assert.equal(region(m)!.textContent, '');
});

test('at 100% and at 120% the sentence names when work starts again, from the same helper as the meter', async (t) => {
  for (const pct of [100, 120]) {
    const m = await open(t);
    const at = later();
    await answer(m, week(pct, at));
    const when = resetLine(at, Date.now())!.replace(/^resets /, '');
    assert.equal(region(m)!.textContent, `The week is used up. Work starts again ${when}.`);
    assert.ok(header(m).textContent.includes(`resets ${when}`));
  }
});

test('at 100% without a reset time the sentence is short', async (t) => {
  const m = await open(t);
  await answer(m, week(100, null));
  assert.equal(region(m)!.textContent, 'The week is used up.');
});

test('at 100% with a reset time in the past the sentence is short', async (t) => {
  const m = await open(t);
  await answer(m, week(100, Date.now() - 60_000));
  assert.equal(region(m)!.textContent, 'The week is used up.');
});

test('the 5-hour window at 100% draws no sentence', async (t) => {
  const m = await open(t);
  await answer(m, () => ({ week: { usedPct: 50, resetsAt: null }, fiveHour: { usedPct: 100, resetsAt: later() } }));
  assert.equal(header(m).textContent.includes('used up'), false);
});

test('the live region is in the page before the sentence, and the same one receives it', async (t) => {
  const m = await open(t);
  const first = region(m);
  assert.ok(first, 'drawn while the meters are loading or missing');
  assert.equal(first!.textContent, '');
  assert.equal(first!.attributes.role, undefined);
  await answer(m, week(99, later()));
  assert.equal(region(m), first);
  await answer(m, week(100, later()));
  assert.equal(region(m), first, 'the same node, so a screen reader announces the new text');
  assert.ok(first!.textContent.startsWith('The week is used up.'));
  await answer(m, week(40, later()));
  assert.equal(region(m), first);
  assert.equal(first!.textContent, '');
});

test('the meters render as before at 100%', async (t) => {
  const m = await open(t);
  await answer(m, week(100, null));
  assert.ok(header(m).textContent.includes('Week 100%'));
  assert.deepEqual(bars(m).map((b) => b.attributes['aria-valuenow']), ['100']);
});
