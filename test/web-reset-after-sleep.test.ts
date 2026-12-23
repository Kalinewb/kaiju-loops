// A reset that passes while the computer sleeps, or as the second of two, is still noticed by the top bar.
process.env.TZ = 'UTC';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, fireWindow, mount } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import { resetClock } from './helpers/reset-clock.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');

const HOUR = 3_600_000;
const doc = (globalThis as any).document;

/** The app with its top bar, a count of the meter reads, long timers held, and a clock that can sleep. */
async function bar(t: TestContext, figures: (now: number) => object) {
  const clock = resetClock(t);
  // Time that passes without any timer firing. resetClock puts the real Date.now back when the test ends.
  let slept = 0;
  const clockNow = Date.now;
  Date.now = () => clockNow() + slept;
  const start = Date.now();
  let calls = 0;
  let remove = () => {};
  function Page() {
    const [there, setThere] = useState(true);
    remove = () => setThere(false);
    return there ? createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }) : null;
  }
  doc.visibilityState = 'visible';
  t.after(() => { doc.visibilityState = 'visible'; });
  const m = await mount(t, () => createElement(Page));
  m.net.on('GET /api/meters', () => { calls++; return figures(start); });
  await act(async () => markStale());
  await m.settle();
  const before = calls;
  return {
    m,
    start,
    clock,
    reads: () => calls - before,
    sleep: (ms: number) => { slept += ms; },
    visibility: async (state: 'visible' | 'hidden') => { doc.visibilityState = state; await act(async () => { doc.fire('visibilitychange', {}); }); await m.settle(); },
    focus: async () => { await act(async () => { fireWindow('focus'); }); await m.settle(); },
    remove: async () => { await act(async () => remove()); },
  };
}
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!.textContent;
const usedUp = (m: Mounted) => find(m.box, (n) => n.getAttribute?.('data-pick') === 'the week used-up sentence')!.textContent;
const resets = (m: Mounted) => header(m).match(/resets /g)?.length ?? 0;
// What the server says: used up until the reset, a new week without a named reset after it.
const weekUsedUp = (start: number) => (Date.now() < start + 2 * HOUR
  ? { week: { usedPct: 100, resetsAt: start + 2 * HOUR }, fiveHour: null }
  : { week: { usedPct: 3, resetsAt: null }, fiveHour: null });

test('after a sleep past the reset, the page becoming visible reads the meters once and drops the stale words', async (t) => {
  const page = await bar(t, weekUsedUp);
  assert.equal(resets(page.m), 1);
  assert.ok(usedUp(page.m).startsWith('The week is used up. Work starts again'));
  page.sleep(3 * HOUR);
  await page.visibility('visible');
  assert.equal(page.reads(), 1);
  assert.equal(resets(page.m), 0);
  assert.equal(usedUp(page.m), '');
  assert.ok(header(page.m).includes('Week 3%'));
});

test('the window getting the focus does the same, and both signals together read once', async (t) => {
  const page = await bar(t, weekUsedUp);
  page.sleep(3 * HOUR);
  await page.focus();
  assert.equal(page.reads(), 1);
  assert.equal(resets(page.m), 0);
  assert.equal(usedUp(page.m), '');
  await page.visibility('visible');
  await page.focus();
  assert.equal(page.reads(), 1);
});

test('before the reset neither signal reads anything, and the timer still works', async (t) => {
  const page = await bar(t, weekUsedUp);
  await page.visibility('visible');
  await page.focus();
  assert.equal(page.reads(), 0);
  assert.equal(resets(page.m), 1);
  await page.clock.pass(page.start + 2 * HOUR);
  await page.m.settle();
  assert.equal(page.reads(), 1);
  assert.equal(resets(page.m), 0);
});

test('becoming hidden reads nothing, also after the reset', async (t) => {
  const page = await bar(t, weekUsedUp);
  await page.visibility('hidden');
  page.sleep(3 * HOUR);
  await page.visibility('hidden');
  assert.equal(page.reads(), 0);
});

test('with two resets and unchanged figures, each is noticed with one read', async (t) => {
  const page = await bar(t, (start) => ({
    week: { usedPct: 50, resetsAt: start + 4 * HOUR },
    fiveHour: { usedPct: 40, resetsAt: start + 2 * HOUR },
  }));
  assert.equal(resets(page.m), 2);
  await page.clock.pass(page.start + 2 * HOUR);
  await page.m.settle();
  assert.equal(page.reads(), 1);
  assert.equal(resets(page.m), 1);
  assert.ok(header(page.m).includes('5-hour 40%'));
  await page.clock.pass(page.start + 4 * HOUR);
  await page.m.settle();
  assert.equal(page.reads(), 2);
  assert.equal(resets(page.m), 0);
});

test('after the page is taken away, no signal reads anything', async (t) => {
  const page = await bar(t, weekUsedUp);
  await page.remove();
  page.sleep(3 * HOUR);
  await page.visibility('visible');
  await page.focus();
  await page.clock.pass(page.start + 3 * HOUR);
  assert.equal(page.reads(), 0);
});
