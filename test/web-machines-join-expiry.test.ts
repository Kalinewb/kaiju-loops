// Loops, "Add a machine": the join line says when its code has run out and stops offering Copy; a fresh code restores both.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const RUN_OUT = /This code has run out\. Press Add a machine for a fresh one\./;

async function screen(t: TestContext, ahead: (n: number) => number) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  let n = 0;
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('POST /api/machines/join-code', () => { n += 1; return json(201, { code: `c${n}`, expiresAt: Date.now() + ahead(n), command: `run ${n}`, note: 'Run this on the computer you want to add.' }); });
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  return m;
}
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

test('a code that runs out while the screen is open says so and loses Copy; a fresh code brings both back', async (t) => {
  const m = await screen(t, (n) => (n === 1 ? 150 : 600_000));
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  assert.ok(byText(m.box as Node_, 'button', 'Copy'));
  assert.doesNotMatch(m.view(), RUN_OUT);
  await wait(300); await m.settle();
  assert.match(m.view(), RUN_OUT);
  assert.equal(byText(m.box as Node_, 'button', 'Copy'), undefined);
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  assert.ok(byText(m.box as Node_, 'button', 'Copy'));
  assert.doesNotMatch(m.view(), RUN_OUT);
  assert.match(m.view(), /works once and for 10 minutes/);
});

test('a code already past its time shows the run-out sentence at once', async (t) => {
  const m = await screen(t, () => -1000);
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  assert.match(m.view(), RUN_OUT);
  assert.equal(byText(m.box as Node_, 'button', 'Copy'), undefined);
});

test('an old timer does not mark a fresh code as run out', async (t) => {
  const m = await screen(t, (n) => (n === 1 ? 150 : 600_000));
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  await press(byText(m.box as Node_, 'button', 'Add a machine')); await m.settle();
  await wait(300); await m.settle();
  assert.doesNotMatch(m.view(), RUN_OUT);
  assert.ok(byText(m.box as Node_, 'button', 'Copy'));
});
