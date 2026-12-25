// The suggested install command under "What I suggest" on Add a project, with stubbed answers: hidden until asked in
// Simple mode, shown first in Advanced mode, used with one press and Undo, and drawn only when a command was found.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const INSTALL = 'npm ci';
const LINE = 'Its packages are installed before the work starts.';
const NOTE = 'It runs with internet. The tests then run without.';
const BUTTON = 'Install them this way';
const FOUND = {
  tools: 'TypeScript', how_to_test: 'One command.', release: 'A script.', activity: 'Daily.',
  checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'maintained', sensitive_areas: [],
};
const REFUSAL = { error: 'That command cannot be used.', tech: 'install refused' };

async function page(t: TestContext, o: { mode?: 'simple' | 'advanced'; found?: Record<string, unknown> } = {}) {
  const projects = [{ id: 'p2', name: '', setup_state: 'setting_up', values: { stage: 'development', repo_url: '/srv/recipes' } }];
  const server = { install: undefined as string | undefined, refuse: false };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  const checks = () => ({ static: [], full: [], timeout_s: 600, ...(server.install ? { install: server.install } : {}) });
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/read', () => ({ state: 'done', found: o.found ?? { ...FOUND, install: INSTALL }, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/checks', checks);
  m.net.on('PATCH /api/projects/p2/checks', (b) => {
    if (server.refuse) return json(400, REFUSAL);
    server.install = b.install as string;
    return new Response(JSON.stringify(checks()), { status: 200, headers: { 'x-change-id': 'c2' } });
  });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return Object.assign(m, { server });
}

const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'read-project')!;
const said = (m: Mounted) => section(m).textContent;
const button = (m: Mounted, label: string) => byText(section(m), 'button', label);
const patches = (m: Mounted) => m.net.sent.filter((s) => s.method === 'PATCH').map((s) => s.body);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const noDialog = (m: Mounted) => assert.equal(dialogs(m.box).length, 0);

test('Simple mode says one command and hides it until asked', async (t) => {
  const m = await page(t);
  assert.ok(said(m).includes(LINE));
  assert.ok(said(m).includes(NOTE));
  assert.ok(button(m, BUTTON));
  assert.equal(said(m).includes(INSTALL), false);
  await press(button(m, 'Show technical detail'));
  assert.ok(said(m).includes(INSTALL));
  assert.deepEqual(patches(m), [], 'nothing is stored until the person presses');
  noDialog(m);
});

test('Advanced mode shows the command first', async (t) => {
  const m = await page(t, { mode: 'advanced' });
  assert.ok(said(m).includes(INSTALL));
  assert.equal(said(m).includes(LINE), false);
  await press(button(m, 'Show plain wording'));
  assert.ok(said(m).indexOf(INSTALL) < said(m).indexOf(LINE));
  noDialog(m);
});

test('two quick presses send one PATCH with only the command, then Undo and In use', async (t) => {
  const m = await page(t);
  (button(m, BUTTON) as any).focus();
  await act(async () => { const b = button(m, BUTTON)!; props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.deepEqual(patches(m), [{ install: INSTALL }]);
  assert.ok(m.view().includes('The project now installs its packages this way.'));
  assert.ok(!button(m, BUTTON));
  assert.equal(focused(m).textContent, 'In use');
  assert.ok(button(m, 'Use these tests'), 'the tests keep their own button');
  m.net.on('POST /api/undo/c2', () => { m.server.install = undefined; return {}; });
  await press(byText(m.box, 'button', 'Undo'));
  await act(async () => markStale('loops'));
  await m.settle();
  assert.ok(button(m, BUTTON));
  noDialog(m);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a refusal is an alert with both wordings`, async (t) => {
    const m = await page(t, { mode });
    m.server.refuse = true;
    await press(button(m, BUTTON));
    await m.settle();
    const alert = (section(m).all() as Node_[]).find((n) => n.attributes.role === 'alert')!;
    const [own, other] = mode === 'simple' ? [REFUSAL.error, REFUSAL.tech] : [REFUSAL.tech, REFUSAL.error];
    assert.ok(alert.textContent.includes(own));
    await press(byText(alert, 'button', mode === 'simple' ? 'Show technical detail' : 'Show plain wording'));
    assert.ok(alert.textContent.includes(other));
    assert.ok(button(m, BUTTON));
    noDialog(m);
  });
}

test('no command found draws nothing', async (t) => {
  const m = await page(t, { found: FOUND });
  assert.equal(said(m).includes('packages are installed'), false);
  assert.equal(said(m).includes(NOTE), false);
  assert.ok(!button(m, BUTTON));
  noDialog(m);
});
