// Add a project with no draft: the first idea makes the draft and is then refused. The page says what is true about it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { words } from '../shared/words.ts';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const IDEA = 'A place for my recipes';

test('a refused first idea says nothing was spent, offers Undo of the new project and keeps the idea', async (t) => {
  const refusal = words('start_talk_no_machine');
  const projects: unknown[] = [];
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('POST /api/projects', () => {
    projects.unshift({ id: 'p2', name: '', setup_state: 'setting_up', values: {} });
    return new Response(JSON.stringify({ id: 'p2', values: {} }), { status: 201, headers: { 'x-change-id': 'c1' } });
  });
  m.net.on('GET /api/projects/p2/start-talk', () => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 }));
  m.net.on('POST /api/projects/p2/start-talk', () => json(409, { error: refusal.plain, tech: refusal.tech }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();

  const box = () => find(m.box, (n) => n.nodeName === 'TEXTAREA' && n.attributes['aria-labelledby'] === 'start-talk')!;
  await act(async () => { props(box()).onChange({ target: { value: IDEA }, currentTarget: box() }); });
  await press(byText(m.box, 'button', 'Ask me questions'));
  await m.settle();

  const alerts = (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent);
  assert.deepEqual(alerts, [`${refusal.plain}Show technical detail`]);
  assert.doesNotMatch(m.box.textContent ?? '', /Nothing was changed/);
  assert.match(m.box.textContent ?? '', /Started a new project\./);
  assert.ok(byText(m.box, 'button', 'Undo'));
  assert.equal(props(box()).value, IDEA);
});
