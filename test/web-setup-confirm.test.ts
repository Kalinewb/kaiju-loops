// "Confirm the plan" on Add a project: drawn only once a look is chosen and the plan is ready, three short lists of plain
// text, one press that adds them with Undo, what is new since the last time, and a refusal in both wordings. Stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { ConfirmState } from '../shared/confirm.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const NO_MOCK = { can_make: false, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0 };
const NO_PROMISES = { can_make: false, undecided: 0, state: 'none', lines: [], outdated: false, failure: null, cost_usd: 0 };

type Item = ConfirmState['items'][number];
const ITEMS: Item[] = [
  { kind: 'part', text: 'Recipes', asked_by: 'owner', there: false },
  { kind: 'part', text: 'A timer', asked_by: 'ai', there: false },
  { kind: 'promise', text: 'You can add a recipe.', asked_by: 'owner', there: false },
  { kind: 'not_included', text: 'No shopping lists.', asked_by: 'owner', there: false },
];
const USAGE = words('confirm_usage_unknown');
const stateOf = (items = ITEMS, over: Partial<ConfirmState> = {}): ConfirmState => {
  const missing = items.filter((i) => !i.there).length;
  return { can_confirm: missing > 0, state: missing ? 'ready' : 'confirmed', items, missing, usage: USAGE, ...over };
};
const NOT_READY = stateOf([], { state: 'not_ready', can_confirm: false });
const NOTE = words('confirm_added', { n: ITEMS.length });
const PATH = '/api/projects/p2/confirm';
const INTRO = 'This goes into your plan. Nothing is built or started.';
const DONE = 'Confirmed. It is in your plan now.';

interface Options { confirm?: ConfirmState; chosen?: number | null; mode?: 'simple' | 'advanced'; unreadable?: boolean }

/** The page against a stub that holds one draft with its looks and its plan to confirm. */
async function page(t: TestContext, o: Options = {}) {
  const server = {
    confirm: o.confirm ?? stateOf(), unreadable: o.unreadable ?? false, chosen: o.chosen === undefined ? 0 : o.chosen,
    refuse: null as null | { error: string; tech: string }, becomesAfterRefusal: null as ConfirmState | null,
  };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => TALK);
  m.net.on('GET /api/projects/p2/looks', () => ({ can_draw: true, state: 'done', looks: [LOOK], chosen: server.chosen, failure: null, cost_usd: 0 }));
  m.net.on('GET /api/projects/p2/mock', () => NO_MOCK);
  m.net.on('GET /api/projects/p2/promises', () => NO_PROMISES);
  m.net.on(`GET ${PATH}`, () => (server.unreadable ? json(500, { error: 'The server could not do that.' }) : server.confirm));
  let before = server.confirm;
  m.net.on(`POST ${PATH}`, () => {
    if (server.refuse) {
      if (server.becomesAfterRefusal) server.confirm = server.becomesAfterRefusal;
      return json(409, server.refuse);
    }
    before = server.confirm;
    server.confirm = stateOf(server.confirm.items.map((i) => ({ ...i, there: true })));
    return { changeId: 'u9', note: NOTE };
  });
  m.net.on('POST /api/undo/u9', () => { server.confirm = before; return { ok: true }; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const settled = async () => {
    await act(async () => { await new Promise((end) => setTimeout(end, 100)); });
    await m.settle();
  };
  const becomes = async (confirm: ConfirmState, topic: 'loops' | 'plan' = 'loops') => {
    server.confirm = confirm;
    await act(async () => markStale(topic));
    await m.settle();
  };
  return Object.assign(m, { server, settled, becomes });
}
type Page = Awaited<ReturnType<typeof page>>;

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'confirm-plan');
const inside = (m: Mounted) => section(m)!.textContent;
const button = (m: Mounted, label: string) => byText(section(m)!, 'button', label);
const link = (m: Mounted) => byText(section(m)!, 'a', 'Open Plan');
const roles = (m: Mounted, role: string) => all(section(m)!).filter((n) => n.attributes.role === role);
const titles = (m: Mounted) => all(section(m)!).filter((n) => n.nodeName === 'H3').map((n) => n.textContent);
const rows = (m: Mounted) => all(section(m)!).filter((n) => n.nodeName === 'LI').map((n) => n.textContent);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const sends = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path, s.body]);
const click = async (p: Page, n: Node_ | undefined) => { await press(n); await p.settled(); };

test('nothing of it is drawn or asked without a chosen look', async (t) => {
  const m = await page(t, { chosen: null });
  assert.ok(!section(m));
  assert.deepEqual(m.net.sent.filter((r) => r.path === PATH), []);
});

test('nothing is drawn while it is not ready, and it comes once it is, under the promises', async (t) => {
  const m = await page(t, { confirm: NOT_READY });
  assert.ok(!section(m));
  await m.becomes(stateOf(), 'plan');
  assert.ok(section(m));
  const headings = all(m.box).filter((n) => n.nodeName === 'H2').map((n) => n.textContent);
  assert.ok(headings.indexOf('Confirm the plan') > headings.indexOf('Choose a look'));
  await m.becomes(NOT_READY, 'loops');
  assert.ok(!section(m));
  assert.deepEqual(sends(m), []);
});

test('a failed read says so and can be asked again', async (t) => {
  const m = await page(t, { unreadable: true });
  assert.match(roles(m, 'status')[0]!.textContent, /could not be loaded\. The server could not do that\./);
  m.server.unreadable = false;
  await click(m, button(m, 'Load again'));
  assert.ok(button(m, 'Confirm the plan'));
});

for (const [mode, key] of [['simple', 'plain'], ['advanced', 'tech']] as const) {
  test(`${mode}: three lists, what the AI added, and the usage line; an empty list is left out`, async (t) => {
    const m = await page(t, { mode });
    assert.ok(inside(m).includes(INTRO));
    assert.deepEqual(titles(m), ['What it has', 'What it must keep', 'Not included']);
    assert.deepEqual(rows(m), ['Recipes', 'A timerThe AI added this', 'You can add a recipe.', 'No shopping lists.']);
    assert.ok(inside(m).includes(USAGE[key]));
    assert.ok(button(m, 'Confirm the plan'));
    assert.ok(!inside(m).includes('since you confirmed'));
    await m.becomes(stateOf(ITEMS.slice(0, 2)));
    assert.deepEqual(titles(m), ['What it has']);
    assert.deepEqual(dialogs(m.box), []);
  });

  test(`${mode}: two quick presses send one request, with Undo, and after Undo the button is back`, async (t) => {
    const m = await page(t, { mode });
    const confirm = button(m, 'Confirm the plan')!;
    await act(async () => { (confirm as any).focus(); props(confirm).onClick(); props(confirm).onClick(); });
    await m.settled();
    assert.deepEqual(sends(m), [['POST', PATH, {}]]);
    assert.ok(m.view().includes(NOTE[key]));
    const line = roles(m, 'status').find((n) => n.textContent === DONE)!;
    assert.ok(line);
    assert.ok(focused(m) === line);
    assert.equal(link(m)!.attributes.href, '/plan');
    assert.ok(!button(m, 'Confirm the plan'));
    await click(m, byText(m.box, 'button', 'Undo'));
    assert.deepEqual(sends(m).at(-1), ['POST', '/api/undo/u9', {}]);
    assert.ok(button(m, 'Confirm the plan'));
    assert.ok(!link(m));
    assert.deepEqual(dialogs(m.box), []);
  });

  test(`${mode}: with some items there already, it says how many are new`, async (t) => {
    const some = (there: number) => stateOf(ITEMS.map((i, n) => ({ ...i, there: n < there })));
    const m = await page(t, { mode, confirm: some(2) });
    assert.ok(inside(m).includes('2 are new since you confirmed.'));
    assert.ok(button(m, 'Add what is new'));
    assert.ok(!button(m, 'Confirm the plan'));
    await m.becomes(some(3));
    assert.ok(inside(m).includes('1 is new since you confirmed.'));
    await click(m, button(m, 'Add what is new'));
    assert.deepEqual(sends(m), [['POST', PATH, {}]]);
    assert.ok(inside(m).includes(DONE));
    assert.deepEqual(dialogs(m.box), []);
  });

  // The first leaves the button in place; the other two take it away, and the refusal is still there.
  for (const [code, after] of [
    ['plan_items_full', null], ['confirm_project_ready', stateOf(ITEMS, { can_confirm: false })], ['confirm_outdated', NOT_READY],
  ] as const) {
    test(`${mode}: a ${code} refusal shows both wordings and has the keyboard`, async (t) => {
      const m = await page(t, { mode });
      const said = words(code, { n: 1 });
      m.server.refuse = { error: said.plain, tech: said.tech };
      m.server.becomesAfterRefusal = after;
      await click(m, button(m, 'Confirm the plan'));
      const alerts = roles(m, 'alert');
      assert.equal(alerts.length, 1);
      assert.ok(focused(m) === alerts[0]);
      assert.ok(alerts[0]!.textContent.includes(said[key]));
      await click(m, byText(alerts[0]!, 'button', mode === 'simple' ? 'Show technical detail' : 'Show plain wording'));
      assert.ok(alerts[0]!.textContent.includes(said.plain) && alerts[0]!.textContent.includes(said.tech));
      assert.equal(!!button(m, 'Confirm the plan'), after === null);
      assert.ok(!byText(m.box, 'button', 'Undo'));
      assert.deepEqual(dialogs(m.box), []);
    });
  }
}

test('the reason a finished project gives points to Plan', () => {
  assert.match(words('confirm_project_ready').plain, /This project is already set up\. Change what it has on Plan\./);
});

test('an item that holds markup is shown as those characters', async (t) => {
  const text = 'Titles show <b>bold</b> words.';
  const m = await page(t, { confirm: stateOf([{ kind: 'promise', text, asked_by: 'ai', there: false }]) });
  assert.ok(rows(m)[0]!.includes(text));
  assert.ok(!all(section(m)!).some((n) => n.nodeName === 'B'));
  assert.deepEqual(dialogs(m.box), []);
});
