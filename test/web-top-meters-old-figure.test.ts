// A figure from before a reset says so, and one that arrives after its reset is read again once.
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
const MINUTE = 60_000;
const OLD = 'from before the reset';
const doc = (globalThis as any).document;
const fails = () => new Response('{"error":"No."}', { status: 500 });

type Figure = { usedPct: number; resetsAt: number | null; sample?: boolean } | null;
type Figures = { week: Figure; fiveHour: Figure };

/** The app with its top bar, long timers held, and a server whose figures and health the test sets. */
async function bar(t: TestContext, first: (start: number) => Figures) {
  const clock = resetClock(t);
  const start = Date.now();
  const server = { fails: false, figures: first(start) };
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
  m.net.on('GET /api/meters', () => { calls++; return server.fails ? fails() : server.figures; });
  // Not settle() alone: a follow-up read starts from an effect, after the first answer is drawn.
  const tick = () => act(async () => { await new Promise<void>((done) => setTimeout(done, 30)); });
  const signal = async (fire: () => void) => { await act(async () => fire()); await tick(); };
  await act(async () => markStale());
  await m.settle();
  await tick();
  return {
    m,
    start,
    server,
    /** Reads made since the page was opened, without the one that drew it. */
    reads: () => calls - 1,
    /** A newer figure reaches the open screens. */
    push: async (figures: Figures) => { server.figures = figures; await signal(() => markStale()); },
    focus: () => signal(() => fireWindow('focus')),
    visible: () => signal(() => { doc.visibilityState = 'visible'; doc.fire('visibilitychange', {}); }),
    minute: async () => { await clock.pass(Date.now()); await tick(); },
    passTo: async (at: number) => { await clock.pass(at); await tick(); },
    remove: () => signal(() => remove()),
  };
}
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!.textContent;
const notes = (m: Mounted) => header(m).split(OLD).length - 1;
const newWeek: Figures = { week: { usedPct: 3, resetsAt: null }, fiveHour: null };
const pastWeek = (start: number): Figures => ({ week: { usedPct: 100, resetsAt: start - MINUTE }, fiveHour: null });

test('the week reset passes while the server fails: the old figure says so until the next good read', async (t) => {
  const page = await bar(t, (start) => ({ week: { usedPct: 100, resetsAt: start + 2 * HOUR }, fiveHour: null }));
  assert.equal(notes(page.m), 0);
  page.server.fails = true;
  await page.passTo(page.start + 2 * HOUR);
  assert.ok(header(page.m).includes(`Week 100%${OLD}`), header(page.m));
  page.server.fails = false;
  page.server.figures = newWeek;
  await page.focus();
  assert.ok(header(page.m).includes('Week 3%'));
  assert.equal(notes(page.m), 0);
});

test('the 5-hour reset passes: only its figure says it is old, the week keeps its reset text', async (t) => {
  const page = await bar(t, (start) => ({
    week: { usedPct: 50, resetsAt: start + 30 * HOUR },
    fiveHour: { usedPct: 100, resetsAt: start + 2 * HOUR },
  }));
  page.server.fails = true;
  await page.passTo(page.start + 2 * HOUR);
  assert.ok(header(page.m).includes(`5-hour 100%${OLD}`), header(page.m));
  assert.equal(notes(page.m), 1);
  assert.match(header(page.m), /Week 50%resets /);
  page.server.fails = false;
  page.server.figures = { week: page.server.figures.week, fiveHour: { usedPct: 7, resetsAt: null } };
  await page.focus();
  assert.ok(header(page.m).includes('5-hour 7%'));
  assert.equal(notes(page.m), 0);
});

test('a page opened on a past reset reads once more and shows the new figure', async (t) => {
  // The first answer is old, the next one is new.
  let answers = 0;
  const page = await bar(t, (start) => ({ get week() { return ++answers === 1 ? pastWeek(start).week : newWeek.week; }, fiveHour: null }));
  assert.equal(page.reads(), 1);
  assert.ok(header(page.m).includes('Week 3%'));
  assert.equal(notes(page.m), 0);
});

test('the same past time again keeps the note and causes no further read, also for a sample figure', async (t) => {
  const page = await bar(t, (start) => ({ week: { usedPct: 100, resetsAt: start - MINUTE, sample: true }, fiveHour: null }));
  assert.equal(page.reads(), 1);
  await page.focus();
  await page.visible();
  await page.minute();
  await page.minute();
  assert.equal(page.reads(), 1);
  assert.ok(header(page.m).includes(`Week 100%${OLD}`), header(page.m));
});

test('two past resets in one answer make one read, a later other one makes one more', async (t) => {
  const page = await bar(t, (start) => ({
    week: { usedPct: 100, resetsAt: start - MINUTE },
    fiveHour: { usedPct: 40, resetsAt: start - 2 * MINUTE },
  }));
  assert.equal(page.reads(), 1);
  assert.equal(notes(page.m), 2);
  await page.push({ week: page.server.figures.week, fiveHour: { usedPct: 41, resetsAt: page.start - 3 * MINUTE } });
  // The push is one read, the new past time one more.
  assert.equal(page.reads(), 3);
  await page.focus();
  await page.minute();
  assert.equal(page.reads(), 3);
});

test('a reset handled while the page was open is not asked for again when the server repeats it', async (t) => {
  const page = await bar(t, (start) => ({ week: { usedPct: 100, resetsAt: start + 2 * HOUR }, fiveHour: null }));
  await page.passTo(page.start + 2 * HOUR);
  assert.equal(page.reads(), 1);
  // The 5-hour time is new, so the reset times are looked at again. The week's past one stands beside it.
  await page.push({ week: { usedPct: 99, resetsAt: page.start + 2 * HOUR }, fiveHour: { usedPct: 5, resetsAt: page.start + 5 * HOUR } });
  assert.equal(page.reads(), 2, 'only the push');
});

for (const [name, signal] of [
  ['the focus', (page: Awaited<ReturnType<typeof bar>>) => page.focus()],
  ['the page becoming visible', (page: Awaited<ReturnType<typeof bar>>) => page.visible()],
  ['a minute passing', (page: Awaited<ReturnType<typeof bar>>) => page.minute()],
] as const) {
  test(`a failed read of a past reset is tried again on ${name}, until one works`, async (t) => {
    // The first answer draws the page, everything after it fails until the test says otherwise.
    let answers = 0;
    const page = await bar(t, (start) => ({
      get week() {
        if (++answers === 1) return pastWeek(start).week;
        throw new Error('the server is not reachable');
      },
      fiveHour: null,
    }));
    assert.equal(page.reads(), 1);
    await signal(page);
    assert.equal(page.reads(), 2);
    assert.ok(header(page.m).includes(`Week 100%${OLD}`), header(page.m));
    page.server.figures = newWeek;
    await signal(page);
    assert.equal(page.reads(), 3);
    assert.ok(header(page.m).includes('Week 3%'));
    await page.focus();
    await page.minute();
    assert.equal(page.reads(), 3);
  });
}

for (const [name, offset] of [['no reset time', null], ['a reset still to come', 2 * HOUR]] as const) {
  test(`with ${name} there is no note and no extra read`, async (t) => {
    const page = await bar(t, (start) => {
      const resetsAt = offset === null ? null : start + offset;
      return { week: { usedPct: 100, resetsAt }, fiveHour: { usedPct: 40, resetsAt } };
    });
    await page.focus();
    await page.visible();
    await page.minute();
    assert.equal(page.reads(), 0);
    assert.equal(notes(page.m), 0);
  });
}

test('after the page is taken away nothing reads', async (t) => {
  let answers = 0;
  const page = await bar(t, (start) => ({
    get week() {
      if (++answers === 1) return pastWeek(start).week;
      throw new Error('the server is not reachable');
    },
    fiveHour: null,
  }));
  assert.equal(page.reads(), 1);
  await page.remove();
  await page.focus();
  await page.visible();
  await page.minute();
  await page.minute();
  assert.equal(page.reads(), 1);
});
