// The View panel's "How it speaks" choice: "Two modes" or "One view for everyone", kept on the device, with Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { byText, choose, createElement, find, mount, press, props, store } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');

const app = (t: TestContext) =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));

const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!;
const viewButton = (m: Mounted) => find(header(m), (n) => n.nodeName === 'BUTTON' && n.textContent.startsWith('View:'))!;
const radio = (m: Mounted, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === value) as Node_ | undefined;
const legends = (m: Mounted) => m.box.all().filter((n) => n.nodeName === 'LEGEND').map((n) => n.textContent);

test('View panel: both ways of speaking are offered and "Two modes" is chosen by default', async (t) => {
  const m = await app(t);
  await press(viewButton(m));
  assert.ok(byText(m.box, 'span', 'Two modes'));
  assert.ok(byText(m.box, 'span', 'One view for everyone'));
  assert.match(m.view(), /Choose Simple or Advanced below\./);
  assert.match(m.view(), /Plain words everywhere\. The technical detail is one press deeper\./);
  assert.equal(props(radio(m, 'modes')!)?.checked, true);
  assert.equal(props(radio(m, 'one')!)?.checked, false);
  assert.deepEqual(legends(m), ['How it speaks', 'Mode', 'Appearance']);
  assert.ok(byText(m.box, 'h3', 'Appearance'));
});

test('View panel: "One view for everyone" is kept on the device, hides Mode, and Undo puts "Two modes" back', async (t) => {
  const m = await app(t);
  await press(viewButton(m));
  await choose(radio(m, 'one')!);
  await m.settle();
  assert.equal(store.get('vibmngr-view'), 'one');
  assert.deepEqual(legends(m), ['How it speaks', 'Appearance']);
  assert.equal(radio(m, 'simple'), undefined, 'the Mode cards are not shown');
  assert.ok(byText(m.box, 'h3', 'Appearance'), 'the Appearance group is always shown');
  assert.equal(props(radio(m, 'one')!)?.checked, true);
  assert.match(m.view(), /View is now One view for everyone\./);
  assert.ok(byText(header(m), 'button', 'View: Dark · Simple'), 'the top bar label is unchanged');
  assert.equal(m.net.sent.filter((s) => s.method === 'PATCH').length, 0, 'the view is never sent to the server');

  await press(byText(m.box, 'button', 'Undo')!);
  await m.settle();
  assert.equal(store.get('vibmngr-view'), 'modes');
  assert.deepEqual(legends(m), ['How it speaks', 'Mode', 'Appearance']);
  assert.equal(props(radio(m, 'modes')!)?.checked, true);
  assert.match(m.view(), /Back to Two modes\./);
});
