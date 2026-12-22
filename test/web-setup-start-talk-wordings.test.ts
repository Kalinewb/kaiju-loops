// "What do you want to build?": a refused send, a refused "Take it back", a refused "Use this summary" and a talk that
// could not be loaded keep both wordings. The mode's own comes first, one press shows the other, and the line that takes
// the keyboard still does. A failure with one wording stays one sentence with no button.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const PLAIN = 'That could not be done right now. Nothing was changed.';
const TECH = 'start talk refused: the job is leased';
const LOADING = 'The questions about your idea could not be loaded. ';
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const talkOf = (over: Record<string, unknown>) => ({ state: 'none', idea: 'Recipes', answered: [], questions: [], summary: null, failure: null, cost_usd: 0, ...over });

interface Case { name: string; talk: Record<string, unknown>; press?: string; role: 'alert' | 'status'; before: string; focus: boolean }
const CASES: Case[] = [
  { name: 'a refused send', talk: { state: 'none' }, press: 'Ask me questions', role: 'alert', before: '', focus: false },
  { name: 'a refused Take it back', talk: { state: 'waiting' }, press: 'Take it back', role: 'alert', before: '', focus: true },
  { name: 'a refused Use this summary', talk: { state: 'summary', summary: SUMMARY }, press: 'Use this summary', role: 'alert', before: '', focus: true },
  { name: 'a talk that could not be loaded', talk: {}, role: 'status', before: LOADING, focus: false },
];

async function page(t: TestContext, c: Case, mode: 'simple' | 'advanced', body: Record<string, string>) {
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => (c.press ? talkOf(c.talk) : json(500, body)));
  m.net.on('POST /api/projects/p2/start-talk', () => json(409, body));
  m.net.on('POST /api/projects/p2/start-talk/use', () => json(409, body));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  if (c.press) {
    await press(byText(m.box, 'button', c.press));
    await m.settle();
  }
  return m;
}

/** The failure's own line: the only alert, or the status that says the talk could not be loaded. */
function line(m: Mounted, c: Case): Node_ {
  const found = (m.box.all() as Node_[]).filter((n) => n.attributes.role === c.role && (c.role === 'alert' || n.textContent.startsWith(LOADING)));
  assert.equal(found.length, 1);
  return found[0];
}
const other = (m: Mounted, c: Case) => find(line(m, c), (n) => 'data-other' in n.attributes);

for (const c of CASES) {
  for (const [mode, first, second, show, hide] of [
    ['simple', PLAIN, TECH, 'Show technical detail', 'Hide technical detail'],
    ['advanced', TECH, PLAIN, 'Show plain wording', 'Hide plain wording'],
  ] as const) {
    test(`${mode}: ${c.name} shows its own wording first and the other on a press`, async (t) => {
      const m = await page(t, c, mode, { error: PLAIN, tech: TECH });
      assert.equal(line(m, c).textContent, `${c.before}${first}${show}`);
      assert.ok(!other(m, c));
      if (c.focus) assert.ok((m.box.ownerDocument as any).activeElement === line(m, c), 'the line has the keyboard');
      if (c.role === 'status') assert.equal((m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').length, 0);
      await press(byText(line(m, c), 'button', show));
      await m.settle();
      assert.equal(other(m, c)!.textContent, second);
      assert.ok(byText(line(m, c), 'button', hide));
    });

    test(`${mode}: ${c.name} with one wording is one sentence with no button`, async (t) => {
      const m = await page(t, c, mode, { error: PLAIN });
      assert.equal(line(m, c).textContent, `${c.before}${PLAIN}`);
      assert.ok(!find(line(m, c), (n) => n.nodeName === 'BUTTON'));
    });
  }
}

for (const [mode, show] of [['simple', 'Show technical detail'], ['advanced', 'Show plain wording']] as const) {
  test(`${mode}: the keyboard on the button of a refused Take it back is handed on when the line goes`, async (t) => {
    const c = CASES[1];
    const m = await page(t, c, mode, { error: PLAIN, tech: TECH });
    const b = byText(line(m, c), 'button', show);
    await press(b);
    assert.ok((m.box.ownerDocument as any).activeElement === b, 'the button has the keyboard');
    m.net.on('GET /api/projects/p2/start-talk', () => talkOf({ state: 'failed', failure: { code: 'x', tech: 'lost', plain: 'No answer.' } }));
    await act(async () => { markStale('loops'); await new Promise((done) => setTimeout(done, 100)); });
    await m.settle();
    assert.equal((m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').length, 0);
    const idea = find(m.box, (n) => n.nodeName === 'TEXTAREA' && n.attributes['aria-describedby'] === 'start-talk-only');
    assert.ok((m.box.ownerDocument as any).activeElement === idea, 'the idea box has the keyboard');
  });
}
