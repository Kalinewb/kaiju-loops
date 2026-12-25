// "Add a project", last step "Start": when the loop was started but nothing can work yet, the message says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const AWAY = words('loop_machine_away', { machineName: 'Laptop', since: '14:00' });
const SAMPLE = words('loop_sample_still');
const RUNNING = words('loop_running', { engineers: 2 });
const DRAFT = { id: 'p2', name: 'Thing', setup_state: 'setting_up', values: { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' } };

/** The Start step, after "Start the loop" was pressed and the server answered `answer`. */
async function started(t: TestContext, answer: () => Response) {
  let at = '/setup';
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: createElement('p', null, 'The Now page') }], { initialEntries: ['/setup'] });
  router.subscribe((s) => { at = s.location.pathname; });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [DRAFT], choices: { machines: [{ value: 'm1', label: 'Laptop' }] } }));
  m.net.on('POST /api/projects/p2/finish', () => new Response(JSON.stringify({ id: 'p2', setup_state: 'ready' }), { status: 200, headers: { 'x-change-id': 'c2' } }));
  m.net.on('POST /api/loops/p2/start', answer);
  m.net.on('POST /api/undo/c3', () => ({ ok: true }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const buttons = (text: string) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent === text);
  const click = async (text: string) => { await act(async () => { await press(buttons(text).at(-1)!); }); await m.settle(); };
  await click('Finish');
  await click('Start the loop');
  return { m, click, buttons, path: () => at, text: () => m.box.textContent ?? '' };
}

const answers = (body: string) => () => new Response(body, { status: 200, headers: { 'x-change-id': 'c3' } });
const loopAnswer = (reason?: object) => answers(JSON.stringify({ project_id: 'p2', state: 'running', reason }));

for (const [code, reason] of [['loop_machine_away', AWAY], ['loop_sample_still', SAMPLE]] as const) {
  test(`${code}: the message is the plain reason, with Undo, and the page goes to Now`, async (t) => {
    const p = await started(t, loopAnswer(reason));
    assert.ok(p.text().includes(`Thing: ${reason.plain}`), p.text());
    assert.ok(!p.text().includes('Thing is running.'));
    assert.equal(p.path(), '/now');
    await p.click('Undo');
    assert.ok(p.m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c3'));
  });
}

test('loop_running: the message says it is running, with Undo', async (t) => {
  const p = await started(t, loopAnswer(RUNNING));
  assert.ok(p.text().includes('Thing is running.'));
  assert.ok(!p.text().includes(RUNNING.plain));
  assert.ok(p.buttons('Undo').length >= 1);
  assert.equal(p.path(), '/now');
});

for (const [what, answer] of [['no reason', loopAnswer()], ['no body', answers('')]] as const) {
  test(`an answer with ${what} gives the usual sentence`, async (t) => {
    const p = await started(t, answer);
    assert.ok(p.text().includes('Thing is running.'), p.text());
    assert.equal(p.path(), '/now');
  });
}

test('a refused start shows the reason in place and does not move on', async (t) => {
  const why = 'Choose a machine for this project first.';
  const p = await started(t, () => json(400, { error: why }));
  const alert = (p.m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent).join('|');
  assert.ok(alert.includes(why), alert);
  assert.ok(!p.text().includes('Thing is running.'));
  assert.equal(p.path(), '/setup');
});
