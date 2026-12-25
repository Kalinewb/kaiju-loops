// "What I suggest" on Add a project: why the stage fits, the team with one press and Undo, and the goal, with stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const FOUND = {
  tools: 'TypeScript', how_to_test: 'One command.', release: 'A script.', activity: 'Daily.',
  checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: [],
};
const WHY = 'It is deployed, and you are its only user.';
const SUGGESTED = { ...FOUND, stage_why: WHY, preset: 'library' };
const HELP = 'A package others build on. People: Architect, 2 engineers.';
const REFUSAL = { error: 'That team cannot be used.', tech: 'loop settings refused: preset' };
const SETTINGS = '/api/loops/p2/settings';

async function page(t: TestContext, o: { found?: Record<string, unknown>; mode?: 'simple' | 'advanced'; unreadable?: boolean } = {}) {
  const projects = [{ id: 'p2', name: '', setup_state: 'setting_up', values: { stage: 'prototype', repo_url: '/srv/recipes' } }];
  const server = { preset: null as string | null, refuse: false };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m = await mount(t, () => createElement(Later));
  const answer = () => ({ values: { preset_id: server.preset, goal: 'steady' }, choices: { presets: [{ value: 'library', label: 'Library', help: HELP }] } });
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/read', () => ({ state: 'done', found: o.found ?? SUGGESTED, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  m.net.on(`GET ${SETTINGS}`, () => (o.unreadable ? json(500, { error: 'The server could not do that.' }) : answer()));
  m.net.on(`PATCH ${SETTINGS}`, (b) => {
    if (server.refuse) return json(409, REFUSAL);
    server.preset = b.preset_id as string;
    return new Response(JSON.stringify(answer()), { status: 200, headers: { 'x-change-id': 'c3' } });
  });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return Object.assign(m, { server });
}

type Page = Awaited<ReturnType<typeof page>>;
const section = (m: Page) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'read-project')!;
const said = (m: Page) => section(m).textContent;
const button = (m: Page, label: string) => byText(section(m), 'button', label);
const inUse = (m: Page) => (section(m).all() as Node_[]).filter((n) => n.nodeName === 'SPAN' && n.textContent === 'In use');
const patches = (m: Page) => m.net.sent.filter((s) => s.method === 'PATCH' && s.path === SETTINGS).map((s) => s.body);
const focused = (m: Page) => (m.box.ownerDocument as any).activeElement as Node_;

test('the reason, the team with its people and the goal are shown, and nothing is stored', async (t) => {
  const m = await page(t);
  assert.ok(said(m).includes(`Stage: In development. ${WHY}`));
  assert.ok(said(m).includes(`Team: Library. ${HELP}`));
  assert.ok(said(m).includes('Goal: Stay steady'));
  assert.ok(said(m).includes('You can change the team and the goal on the project\'s Settings page.'));
  assert.ok(button(m, 'Use this team'));
  assert.deepEqual(patches(m), []);
  assert.equal(dialogs(m.box).length, 0);
});

test('two quick presses send one change, In use takes the keyboard, and Undo brings the button back', async (t) => {
  const m = await page(t);
  const b = button(m, 'Use this team')!;
  (b as any).focus();
  await act(async () => { props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.deepEqual(patches(m), [{ preset_id: 'library' }]);
  assert.equal(inUse(m).length, 1);
  assert.ok(focused(m) === inUse(m)[0]);
  assert.ok(m.box.textContent.includes('The project now uses this team.'));
  m.net.on('POST /api/undo/c3', () => { m.server.preset = null; return {}; });
  await press(byText(m.box, 'button', 'Undo'));
  await act(async () => markStale('loops'));
  await m.settle();
  assert.ok(button(m, 'Use this team'));
  assert.equal(inUse(m).length, 0);
  assert.equal(dialogs(m.box).length, 0);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a refusal is shown beside the button in both wordings`, async (t) => {
    const m = await page(t, { mode });
    m.server.refuse = true;
    await press(button(m, 'Use this team'));
    await m.settle();
    const alert = (section(m).all() as Node_[]).find((n) => n.attributes.role === 'alert')!;
    const [own, other] = mode === 'simple' ? [REFUSAL.error, REFUSAL.tech] : [REFUSAL.tech, REFUSAL.error];
    assert.ok(alert.textContent.includes(own));
    await press(byText(alert, 'button', mode === 'simple' ? 'Show technical detail' : 'Show plain wording'));
    assert.ok(alert.textContent.includes(other));
    assert.ok(button(m, 'Use this team'));
    assert.equal(dialogs(m.box).length, 0);
  });
}

test('without a found team the settings are not asked for and no team line is drawn', async (t) => {
  const m = await page(t, { found: FOUND });
  assert.ok(said(m).includes('Stage: In development'));
  assert.ok(!said(m).includes('Team:') && !said(m).includes('Goal:'));
  assert.deepEqual(m.net.sent.filter((s) => s.path === SETTINGS), []);
});

for (const [name, o] of [['settings that cannot be read', { unreadable: true }], ['a team that is not offered', { found: { ...SUGGESTED, preset: 'gone' } }]] as const) {
  test(`${name}: no team line, and the other suggestions can be used`, async (t) => {
    const m = await page(t, o);
    assert.ok(!said(m).includes('Team:') && !said(m).includes('Goal:'));
    assert.ok(button(m, 'Use this stage'));
    assert.ok(button(m, 'Use these tests'));
    assert.equal(dialogs(m.box).length, 0);
  });
}
