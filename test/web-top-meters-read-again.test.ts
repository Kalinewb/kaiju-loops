// A read of the meters that fails at a reset, for example just after the computer wakes, is tried again until one works.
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
const fails = () => new Response('{"error":"No."}', { status: 500 });

/** The app with its top bar, long timers held, a clock that can sleep, and a server that can fail or keep a read waiting. */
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
  const server = { mode: 'good' as 'good' | 'fails' | 'waits', answer: (_: Response | object) => {} };
  m.net.on('GET /api/meters', () => {
    calls++;
    if (server.mode === 'fails') return fails();
    if (server.mode === 'good') return figures(start);
    return new Promise<Response | object>((done) => { server.answer = done; }) as unknown as object;
  });
  await act(async () => markStale());
  await m.settle();
  const before = calls;
  // Not settle(): that waits for every request, and a read can be kept waiting on purpose.
  const tick = () => act(async () => { await new Promise<void>((done) => setTimeout(done, 30)); });
  const signal = async (fire: () => void) => { await act(async () => fire()); await tick(); };
  return {
    m,
    start,
    server,
    reads: () => calls - before,
    sleep: (ms: number) => { slept += ms; },
    focus: () => signal(() => fireWindow('focus')),
    visible: () => signal(() => { doc.visibilityState = 'visible'; doc.fire('visibilitychange', {}); }),
    hidden: () => signal(() => { doc.visibilityState = 'hidden'; doc.fire('visibilitychange', {}); }),
    minute: async () => { await clock.pass(Date.now()); await tick(); },
    passTo: async (at: number) => { await clock.pass(at); await tick(); },
    answer: async (a: Response | object) => { await act(async () => server.answer(a)); await tick(); },
    remove: () => signal(() => remove()),
  };
}
type Page = Awaited<ReturnType<typeof bar>>;
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!.textContent;
const usedUp = (m: Mounted) => find(m.box, (n) => n.getAttribute?.('data-pick') === 'the week used-up sentence')!.textContent;
const resets = (m: Mounted) => header(m).match(/resets /g)?.length ?? 0;
// What the server says: used up until the reset, a new week without a named reset after it.
const weekUsedUp = (start: number) => (Date.now() < start + 2 * HOUR
  ? { week: { usedPct: 100, resetsAt: start + 2 * HOUR }, fiveHour: null }
  : { week: { usedPct: 3, resetsAt: null }, fiveHour: null });

/** The reset passes while the server answers with an error. */
async function failedAtReset(t: TestContext) {
  const page = await bar(t, weekUsedUp);
  assert.ok(usedUp(page.m).startsWith('The week is used up. Work starts again'));
  page.server.mode = 'fails';
  await page.passTo(page.start + 2 * HOUR);
  assert.equal(usedUp(page.m), '');
  assert.equal(page.reads(), 1);
  assert.ok(header(page.m).includes('Week 100%'));
  page.server.mode = 'good';
  return page;
}

for (const [name, signal] of [
  ['the focus', (page: Page) => page.focus()],
  ['the page becoming visible', (page: Page) => page.visible()],
  ['a minute passing', (page: Page) => page.minute()],
] as const) {
  test(`after a failed read at a reset, ${name} reads again and shows the new figure`, async (t) => {
    const page = await failedAtReset(t);
    await signal(page);
    assert.equal(page.reads(), 2);
    assert.ok(header(page.m).includes('Week 3%'));
    // The read worked, so nothing asks again.
    await page.focus();
    await page.visible();
    await page.minute();
    await page.minute();
    assert.equal(page.reads(), 2);
  });
}

test('the page becoming hidden does not try again', async (t) => {
  const page = await failedAtReset(t);
  await page.hidden();
  assert.equal(page.reads(), 1);
});

test('three failures in a row are three reads, never two at once', async (t) => {
  const page = await bar(t, weekUsedUp);
  page.server.mode = 'waits';
  await page.passTo(page.start + 2 * HOUR);
  const tries = [() => page.focus(), () => page.visible(), () => page.minute()];
  for (let n = 1; n <= 3; n++) {
    assert.equal(page.reads(), n);
    await page.focus();
    await page.visible();
    await page.minute();
    assert.equal(page.reads(), n, 'a read is under way');
    await page.answer(fails());
    assert.equal(page.reads(), n);
    if (n < 3) await tries[n - 1]();
  }
});

const both = (start: number) => (Date.now() < start + 2 * HOUR
  ? { week: { usedPct: 100, resetsAt: start + 4 * HOUR }, fiveHour: { usedPct: 40, resetsAt: start + 2 * HOUR } }
  : { week: { usedPct: 3, resetsAt: null }, fiveHour: { usedPct: 7, resetsAt: null } });

test('the week reset passing after a failed 5-hour read drops both reset texts, and the next good read shows the new figures', async (t) => {
  const page = await bar(t, both);
  page.server.mode = 'fails';
  await page.passTo(page.start + 2 * HOUR);
  assert.equal(resets(page.m), 1);
  page.sleep(2 * HOUR);
  await page.focus();
  assert.equal(page.reads(), 2, 'one read, not one for the reset and one for the retry');
  assert.equal(resets(page.m), 0);
  assert.equal(usedUp(page.m), '');
  page.server.mode = 'good';
  await page.focus();
  assert.equal(page.reads(), 3);
  assert.ok(header(page.m).includes('Week 3%'));
  assert.ok(header(page.m).includes('5-hour 7%'));
});

test('a reset that passes while a read is under way is read once that one has worked', async (t) => {
  const page = await bar(t, both);
  page.server.mode = 'waits';
  await page.passTo(page.start + 2 * HOUR);
  page.sleep(2 * HOUR);
  await page.focus();
  assert.equal(page.reads(), 1);
  assert.equal(resets(page.m), 0);
  page.server.mode = 'good';
  // The answer was made before the week reset, so it still holds the old week.
  await page.answer({ week: { usedPct: 100, resetsAt: page.start + 4 * HOUR }, fiveHour: null });
  assert.equal(page.reads(), 2);
  assert.ok(header(page.m).includes('Week 3%'));
});

for (const [name, late] of [['before', false], ['after', true]] as const) {
  test(`after the page is taken away ${name} the failed answer arrives, nothing reads`, async (t) => {
    const page = await bar(t, weekUsedUp);
    page.server.mode = 'waits';
    await page.passTo(page.start + 2 * HOUR);
    if (!late) await page.answer(fails());
    await page.remove();
    if (late) await page.answer(fails());
    await page.focus();
    await page.visible();
    await page.minute();
    await page.minute();
    assert.equal(page.reads(), 1);
  });
}
