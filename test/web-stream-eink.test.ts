// KL-040: in E-ink the live connection never opens; the screen says when it was updated and offers "Update now".
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, choose, createElement, dialogs, eventSources, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { openStream, closeStream, streamState } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

const EINK = { 'vibmngr-appearance': 'eink' };
const app = (t: TestContext, saved: Record<string, string>) =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(App) }), { saved });
const viewButton = (m: Mounted) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.startsWith('View:'));
const pick = (m: Mounted, value: string) => choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === value));
const nowReads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path.startsWith('/api/now')).length;
const updatedAt = (m: Mounted) => /Updated (\d\d:\d\d)/.exec(m.view())?.[1];

test.afterEach(() => { closeStream(); resetAppearance(); });

test('openStream: nothing in E-ink and the state stays off; in Dark one connection that connects, and closeStream closes it', async (t) => {
  await mount(t, () => createElement('div'), { me: null, saved: EINK });
  openStream();
  assert.equal(eventSources.length, 0);
  assert.equal(streamState(), 'off');
  closeStream();

  await mount(t, () => createElement('div'), { me: null, saved: { 'vibmngr-appearance': 'dark' } });
  openStream();
  assert.equal(eventSources.length, 1);
  assert.equal(eventSources[0].url, '/api/stream');
  assert.equal(streamState(), 'connecting');
  await act(async () => { eventSources[0].onopen!({}); });
  assert.equal(streamState(), 'connected');
  closeStream();
  assert.equal(eventSources[0].closed, true);
  assert.equal(streamState(), 'off');
});

test('the signed-in app opens no connection in E-ink and still offers "Update now"; in Dark it opens exactly one', async (t) => {
  const eink = await app(t, EINK);
  assert.equal(eventSources.length, 0);
  assert.equal(streamState(), 'off');
  assert.ok(byText(eink.box, 'button', 'Update now'));
  assert.match(eink.view(), /Updated \d\d:\d\d · Update now/);

  await app(t, {});
  assert.equal(eventSources.length, 1);
  assert.equal(eventSources[0].url, '/api/stream');
});

test('switching Dark to E-ink in the View panel closes the connection and opens none; switching back opens a new one', async (t) => {
  const m = await app(t, {});
  assert.equal(eventSources.length, 1);
  const first = eventSources[0];
  assert.equal(first.closed, false);
  await press(viewButton(m));
  assert.equal(dialogs(m.box).length, 1);
  await pick(m, 'eink');
  assert.equal(first.closed, true);
  assert.equal(eventSources.length, 1, 'no connection opened in its place');
  assert.equal(streamState(), 'off');
  await pick(m, 'dark');
  assert.equal(eventSources.length, 2);
  assert.equal(eventSources[1].closed, false);
  assert.equal(eventSources[1].url, '/api/stream');
});

test('"Update now" in E-ink asks the server for the board again and moves the "Updated" time, with no connection', async (t) => {
  const realNow = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => realNow() + offset);
  const m = await app(t, EINK);
  const before = nowReads(m);
  assert.ok(before >= 1, 'the board was read once on opening');
  const shown = updatedAt(m);
  assert.ok(shown, 'the time is shown');
  offset = 2 * 60 * 60 * 1000;
  await press(byText(m.box, 'button', 'Update now'));
  await m.settle();
  assert.equal(nowReads(m), before + 1, 'a second GET /api/now');
  assert.notEqual(updatedAt(m), shown, 'the Updated time moved');
  assert.equal(eventSources.length, 0);
  assert.equal(streamState(), 'off');
});
