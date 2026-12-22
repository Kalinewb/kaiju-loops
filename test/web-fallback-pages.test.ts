// The two fallback pages: what a crashed page shows, and the page for an address with nothing at it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter, useLocation } from 'react-router-dom';
import { byText, createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { CRASHED, WORKING, clearsCrash } = await import('../web/src/lib/crash.ts');

const HEADING = 'This page stopped working';
const SECRET = '/srv/secret';

/** Throws on the addresses in `bad`, otherwise draws a page named after the address. */
function Probe({ bad }: { bad: string[] }) {
  const { pathname } = useLocation();
  if (bad.includes(pathname)) throw new Error(`cannot read ${SECRET}/file`);
  return createElement('p', null, `Page at ${pathname}`);
}

const crashy = (t: TestContext, bad: string[], at: string) => {
  // React logs every caught error; keep the test output readable.
  const log = console.error;
  console.error = () => {};
  t.after(() => { console.error = log; });
  const router = createMemoryRouter(CATCH_ALL, { initialEntries: [at] });
  return { router, mounted: mount(t, () => createElement(RouterShell, { router, children: createElement(ErrorBoundary, { children: createElement(Probe, { bad }) }) })) };
};

test('a page that throws shows the crash screen with its words and one way out, never the error', async (t) => {
  const { mounted } = crashy(t, ['/boom'], '/boom');
  const m = await mounted;
  const view = m.view();
  assert.ok(view.includes(HEADING));
  assert.ok(view.includes('Something went wrong while showing it. What you had already saved is still there.'));
  assert.ok(byText(m.box, 'button', 'Reload page'));
  const out = byText(m.box, 'a', 'Still not working? Go to Now');
  assert.equal(out?.attributes.href, '/now');
  assert.equal(view.includes(SECRET), false, 'the thrown message is never shown');
  assert.equal(view.includes('cannot read'), false);
});

test('moving from a crashed address to another page clears the crash', async (t) => {
  const { router, mounted } = crashy(t, ['/boom'], '/boom');
  const m = await mounted;
  assert.ok(m.view().includes(HEADING));
  await act(async () => { await router.navigate('/fine'); });
  await m.settle();
  assert.equal(m.view().includes(HEADING), false);
  assert.ok(m.view().includes('Page at /fine'));
});

test('moving to another address that also throws shows the crash screen again', async (t) => {
  const { router, mounted } = crashy(t, ['/boom', '/bang'], '/boom');
  const m = await mounted;
  await act(async () => { await router.navigate('/bang'); });
  await m.settle();
  assert.ok(m.view().includes(HEADING));
  assert.equal(m.view().includes(SECRET), false);
  assert.equal(m.view().includes('Page at'), false);
});

test('clearsCrash: true only when it was crashed before and the visit differs', () => {
  assert.equal(clearsCrash(CRASHED, 'a', 'b'), true);
  assert.equal(clearsCrash(WORKING, 'a', 'b'), false, 'not crashed before');
  assert.equal(clearsCrash(CRASHED, 'a', 'a'), false, 'the same visit');
  assert.equal(clearsCrash(WORKING, 'a', 'a'), false);
});

test('an address with nothing there shows Not found, and one way to Now', async (t) => {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/nowhere'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  const view = m.view();
  assert.ok(view.includes('Not found'));
  assert.ok(view.includes('There is nothing at this address.'));
  const link = byText(m.box, 'a', 'Go to Now') as Node_ | undefined;
  assert.equal(link?.attributes.href, '/now');
  assert.ok(find(m.box, (n) => n.nodeName === 'H1' && n.textContent === 'Not found') ?? view.includes('Not found'));
});
