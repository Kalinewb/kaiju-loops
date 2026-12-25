// After another preset, the message on the Loop page says who joined, rests and works again, in the person's wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';

const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { clearToasts } = await import('../web/src/lib/toast.ts');

const URL = '/api/loops/p1/settings';
const ANSWER = {
  values: { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 },
  choices: { presets: [{ value: 'small', label: 'Small team' }, { value: 'big', label: 'Big team' }] },
};
const NOTE = words('loop_team_swapped', { added: JSON.stringify([['p_1', 'Maintainer']]), resting: JSON.stringify([['p_2', 'Feature designer']]) });

async function choosePreset(t: TestContext, mode: 'simple' | 'advanced', setup: 'guided' | 'all', reply: object) {
  clearToasts();
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/settings'] });
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Later), { me: null });
  m.net.on(`GET ${URL}`, () => ANSWER);
  m.net.on(`PATCH ${URL}`, () => new Response(JSON.stringify(reply), { status: 200, headers: { 'x-change-id': 'c9' } }));
  m.net.on('POST /api/undo/c9', () => ({ ok: true }));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup }); show(true); });
  await m.settle();
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === 'big')!);
  await m.settle();
  return m;
}

async function undo(m: Awaited<ReturnType<typeof choosePreset>>) {
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c9'));
}

for (const setup of ['guided', 'all'] as const) {
  for (const [mode, says, other] of [['simple', 'plain', 'tech'], ['advanced', 'tech', 'plain']] as const) {
    test(`${setup}, ${mode}: the note is told in the ${says} wording, with a working Undo`, async (t) => {
      const m = await choosePreset(t, mode, setup, { ...ANSWER, note: NOTE });
      assert.ok(m.view().includes(NOTE[says]), m.view());
      assert.ok(!m.view().includes(NOTE[other]));
      await undo(m);
    });
  }

  test(`${setup}: an answer without a note says "Changed the preset."`, async (t) => {
    const m = await choosePreset(t, 'simple', setup, ANSWER);
    assert.ok(m.view().includes('Changed the preset.'));
    await undo(m);
  });
}
