// The loop's preset, goal and pace on the Loop page: shown from the server's answer, each change one PATCH with only
// the changed key, Undo through /api/undo, a refusal in the server's words, and a failed first read with its retry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const URL = '/api/loops/p1/settings';
const ANSWER = {
  values: { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 },
  choices: { presets: [{ value: 'small', label: 'Small team' }, { value: 'big', label: 'Big team' }] },
};

async function loop(t: TestContext, o: { failFirst?: boolean } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/settings'] });
  const m = await mount(t, () => createElement(Later));
  let failed = !o.failFirst;
  m.net.on(`GET ${URL}`, () => { if (!failed) { failed = true; return json(500, { error: 'The loop settings could not be read.' }); } return ANSWER; });
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH' && s.path === URL);
const radio = (m: M, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value);

test('the preset cards, both goal cards and "Engineers at most" show from the answer', async (t) => {
  const m = await loop(t);
  const view = m.view();
  for (const s of ['Small team', 'Big team', 'Finish fast', 'Stay steady', 'Engineers at most']) assert.ok(view.includes(s), s);
  assert.equal(dialogs(m.box).length, 0);
});

test('choosing "Finish fast" sends one PATCH with only the goal, offers Undo, and Undo posts the change id', async (t) => {
  const m = await loop(t);
  m.net.on(`PATCH ${URL}`, () => new Response(JSON.stringify({ ...ANSWER, values: { ...ANSWER.values, goal: 'fast' } }), { status: 200, headers: { 'x-change-id': 'c9' } }));
  m.net.on('POST /api/undo/c9', () => ({ ok: true }));
  await choose(radio(m, 'fast'));
  await m.settle();
  assert.equal(patches(m).length, 1);
  assert.deepEqual(patches(m)[0].body, { goal: 'fast' });
  assert.ok(m.view().includes('Changed the goal.'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c9'));
});

test('a change the server refuses shows its text, offers no Undo, and the stored goal stays shown', async (t) => {
  const m = await loop(t);
  const why = 'Pick one of the choices.';
  m.net.on(`PATCH ${URL}`, () => json(400, { error: why }));
  await choose(radio(m, 'fast'));
  await m.settle();
  assert.ok(m.view().includes(why));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.equal(props(radio(m, 'fast')).checked, false);
  assert.equal(props(radio(m, 'steady')).checked, true);
  assert.equal(m.view().includes('Finish by'), false, 'the finish date of "Finish fast" did not appear');
});

test('an answer without a change id says "Nothing was changed." and offers no Undo', async (t) => {
  const m = await loop(t);
  m.net.on(`PATCH ${URL}`, () => ANSWER);
  await choose(radio(m, 'fast'));
  await m.settle();
  assert.equal(patches(m).length, 1);
  assert.ok(m.view().includes('Nothing was changed.'));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('a failed first read shows the retry from LoadState, and the retry reads again', async (t) => {
  const m = await loop(t, { failFirst: true });
  assert.ok(m.view().includes('The loop settings could not be read.'));
  assert.equal(m.view().includes('Engineers at most'), false);
  await press(byText(m.box, 'button', 'Try again') ?? byText(m.box, 'button', 'Retry'));
  await m.settle();
  assert.ok(m.view().includes('Engineers at most'));
});
