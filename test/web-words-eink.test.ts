// Words in Simple and Advanced, and E-ink: the stream never opens and "Update now" takes its place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, mount, press } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';
import type { Mode } from '../shared/api.ts';

const { Words } = await import('../web/src/components/Words.tsx');
const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { openStream, closeStream } = await import('../web/src/lib/stream.ts');
const { setAppearance } = await import('../web/src/lib/appearance.ts');

const TECH = 'attempt 2: ./dev/hosting.sh exit 1';
const PLAIN = 'The second try failed: the tests did not pass.';
const me = (mode: Mode) => ({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' as const });
const words = (t: TestContext, mode: Mode) => mount(t, () => createElement(Words, { tech: TECH, plain: PLAIN }), { me: null }).then(async (m) => {
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe(me(mode)));
  return m;
});
const app = (t: TestContext, saved: Record<string, string>) =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(App) }), { saved });

test('Words: Simple shows the plain wording and keeps the technical one until asked', async (t) => {
  const m = await words(t, 'simple');
  assert.match(m.view(), /The second try failed/);
  assert.equal(m.view().includes('hosting.sh'), false);
  await press(byText(m.box, 'button', 'Show technical detail'));
  assert.match(m.view(), /hosting\.sh exit 1/);
  await press(byText(m.box, 'button', 'Hide technical detail'));
  assert.equal(m.view().includes('hosting.sh'), false);
});

test('Words: Advanced shows the technical wording, with the plain one one press away', async (t) => {
  const m = await words(t, 'advanced');
  assert.match(m.view(), /hosting\.sh exit 1/);
  assert.equal(m.view().includes('The second try failed'), false);
  await press(byText(m.box, 'button', 'Show plain wording'));
  assert.match(m.view(), /The second try failed/);
});

test('E-ink: the stream never opens, and Now says when it was updated with an "Update now" button', async (t) => {
  const m = await app(t, { 'vibmngr-appearance': 'eink' });
  assert.equal(eventSources.length, 0);
  assert.match(m.view(), /Updated \d\d:\d\d · Update now/);
  const before = m.net.sent.filter((s) => s.path === '/api/me').length;
  await press(byText(m.box, 'button', 'Update now'));
  await m.settle();
  assert.equal(m.net.sent.filter((s) => s.path === '/api/me').length, before + 1, 'Update now asks the server again');
  assert.equal(eventSources.length, 0);
});

test('Dark opens the stream and shows no "Update now"; switching to E-ink closes it, switching back opens it', async (t) => {
  const m = await app(t, {});
  assert.equal(eventSources.length, 1);
  assert.equal(eventSources[0].url, '/api/stream');
  assert.equal(m.view().includes('Update now'), false);
  await act(async () => setAppearance('eink'));
  assert.equal(eventSources[0].closed, true);
  assert.match(m.view(), /Update now/);
  await act(async () => setAppearance('dark'));
  assert.equal(eventSources.length, 2);
  assert.equal(find(m.box, (n) => n.textContent === 'Update now'), undefined);
});

test('openStream does nothing in E-ink, whoever asks', async (t) => {
  await mount(t, () => createElement('div'), { saved: { 'vibmngr-appearance': 'eink' } });
  openStream();
  assert.equal(eventSources.length, 0);
  closeStream();
});
