// "Check the promises" while a change is on its way: every button that sends one is off with the reason 'Saving…' and keeps
// the keyboard, nothing more is sent, what is typed stays, and after Remove the keyboard goes to the next line whether that
// is open for editing or not. Stubbed answers that the test holds back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { PromiseLine, PromiseState } from '../shared/promise-list.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOK = { name: 'Paper', line: 'Calm, like a cookbook.', css: 'h1 { margin: 0 }', html: '<main><h1>Paper recipes</h1></main>' };
const LOOKS = { can_draw: true, state: 'done', looks: [LOOK], chosen: 0, failure: null, cost_usd: 0 };
const NO_MOCK = { can_make: false, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0 };
const LINES: PromiseLine[] = [
  { id: 'a', kind: 'promise', text: 'You can add a recipe.', by: 'ai' },
  { id: 'b', kind: 'promise', text: 'Your recipes are kept.', by: 'owner' },
  { id: 'n', kind: 'not_included', text: 'No shopping lists.', by: 'ai' },
];
const stateOf = (over: Partial<PromiseState> = {}): PromiseState => ({ can_make: true, undecided: 0, state: 'done', lines: LINES, outdated: false, failure: null, cost_usd: 0, ...over });
const REFUSAL = { error: 'The list says that already. Nothing was changed.', tech: 'promises line refused: another line has the same text' };
const NOTE = { tech: 'promises line changed', plain: 'The sentence was changed.' };
const UNDECIDED = 'First choose Keep or Remove for every part above.';
const PATH = '/api/projects/p2/promises';

/** The page with a stub whose answers to changes wait until the test lets them go. */
async function page(t: TestContext, list = stateOf()) {
  const server = { list, refuse: false };
  let waiting: (() => void)[] = [];
  const held = (answer: () => unknown) => new Promise<unknown>((end) => waiting.push(() => end(server.refuse ? json(409, REFUSAL) : answer())));
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => TALK);
  m.net.on('GET /api/projects/p2/looks', () => LOOKS);
  m.net.on('GET /api/projects/p2/mock', () => NO_MOCK);
  m.net.on(`GET ${PATH}`, () => server.list);
  m.net.on(`POST ${PATH}`, () => held(() => server.list));
  const changed = (lines: PromiseLine[]) => { server.list = { ...server.list, lines }; return { changeId: null, note: NOTE }; };
  m.net.on(`POST ${PATH}/lines`, (b) => held(() => changed([...server.list.lines, { id: 'new', by: 'owner', ...b }])));
  for (const { id } of LINES) {
    m.net.on(`PATCH ${PATH}/lines/${id}`, (b) => held(() => changed(server.list.lines.map((l) => (l.id === id ? { ...l, text: b.text } : l)))));
    m.net.on(`DELETE ${PATH}/lines/${id}`, () => held(() => changed(server.list.lines.filter((l) => l.id !== id))));
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const answer = async () => {
    await act(async () => { waiting.forEach((go) => go()); waiting = []; await new Promise((end) => setTimeout(end, 100)); });
    await m.settle();
  };
  return Object.assign(m, { server, answer });
}

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'check-promises')!;
const buttons = (m: Mounted, label: string) => all(section(m)).filter((n) => n.nodeName === 'BUTTON' && n.textContent === label);
const button = (m: Mounted, label: string) => buttons(m, label)[0]!;
const named = (m: Mounted, name: string) => find(section(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === name)!;
const roles = (m: Mounted, role: string) => all(section(m)).filter((n) => n.attributes.role === role);
const saving = (m: Mounted) => roles(m, 'status').filter((n) => n.textContent === 'Saving…');
const field = (m: Mounted, label: string) => {
  const l = byText(section(m), 'label', label)!;
  return find(section(m), (n) => n.nodeName === 'INPUT' && n.attributes.id === l.attributes.for)!;
};
const type = (n: Node_, value: string) => act(async () => { (n as any).focus(); props(n).onChange({ target: { value } }); });
const enter = (n: Node_) => act(async () => { props(n).onKeyDown({ key: 'Enter', preventDefault() {}, nativeEvent: {} }); });
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const sends = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path]);
const off = (n: Node_) => n.attributes['aria-disabled'] === 'true';
const ADD = 'Add to what your app will do';

/** Every button that sends a change is off and points to the reason, without being `disabled`. */
function allOff(m: Mounted) {
  assert.equal(saving(m).length, 1);
  const sending = ['Save', 'Remove', 'Add', 'Write them again'].flatMap((label) => buttons(m, label));
  assert.ok(sending.length >= 6);
  for (const b of sending) {
    assert.ok(off(b), b.textContent);
    assert.equal(b.attributes['aria-describedby'], saving(m)[0]!.attributes.id);
    assert.ok(!props(b).disabled);
  }
}

test('while a Save is on its way every sending button says why it is off, and nothing more is sent', async (t) => {
  const m = await page(t);
  assert.equal(saving(m).length, 0);
  await press(named(m, 'Change: You can add a recipe.'));
  await type(field(m, 'Change this sentence'), 'You can add a dish.');
  const save = button(m, 'Save');
  await press(save);
  allOff(m);
  assert.ok(focused(m) === save);
  assert.ok(!off(button(m, 'Cancel')));
  assert.ok(!off(button(m, 'Change')));

  await type(field(m, ADD), 'Search recipes.');
  await press(button(m, 'Remove'));
  await press(button(m, 'Add'));
  await press(button(m, 'Write them again'));
  await enter(field(m, ADD));
  assert.deepEqual(sends(m), [['PATCH', `${PATH}/lines/a`]]);

  await m.answer();
  assert.equal(saving(m).length, 0);
  assert.equal(props(field(m, ADD)).value, 'Search recipes.');
  assert.ok(!off(button(m, 'Add')));
  await press(button(m, 'Add'));
  await m.answer();
  await press(button(m, 'Remove'));
  await m.answer();
  await press(button(m, 'Write them again'));
  assert.equal(saving(m).length, 1);
  await m.answer();
  assert.deepEqual(sends(m).map(([method, path]) => `${method} ${path}`), [`PATCH ${PATH}/lines/a`, `POST ${PATH}/lines`, `DELETE ${PATH}/lines/a`, `POST ${PATH}`]);
});

test('text typed into the saved field during the wait keeps the field open', async (t) => {
  const m = await page(t);
  await press(named(m, 'Change: You can add a recipe.'));
  await type(field(m, 'Change this sentence'), 'You can add a dish.');
  await press(button(m, 'Save'));
  await type(field(m, 'Change this sentence'), 'You can add a soup.');
  await enter(field(m, 'Change this sentence'));
  await m.answer();
  assert.equal(sends(m).length, 1);
  assert.equal(props(field(m, 'Change this sentence')).value, 'You can add a soup.');
});

for (const [name, label] of [['Write the promises', 'none'], ['Ask again', 'waiting'], ['Try again', 'failed']] as const) {
  test(`${name} is off with its reason while it is on its way`, async (t) => {
    const m = await page(t, stateOf({ state: label, lines: [] }));
    await press(button(m, name));
    assert.equal(saving(m).length, 1);
    assert.ok(off(button(m, name)));
    assert.equal(button(m, name).attributes['aria-describedby'], saving(m)[0]!.attributes.id);
    await m.answer();
    assert.equal(saving(m).length, 0);
    assert.ok(!off(button(m, name)));
  });
}

test('after a refusal the line is gone, the buttons are on and the refusal has the keyboard', async (t) => {
  const m = await page(t);
  m.server.refuse = true;
  await press(button(m, 'Remove'));
  allOff(m);
  await m.answer();
  assert.equal(saving(m).length, 0);
  assert.ok(buttons(m, 'Remove').every((b) => !off(b)));
  assert.ok(focused(m) === roles(m, 'alert')[0]);
});

for (const when of ['before the press', 'while the answer is on its way'] as const) {
  test(`after Remove the keyboard goes to the next line's field, opened ${when}`, async (t) => {
    const m = await page(t);
    const open = () => press(named(m, 'Change: Your recipes are kept.'));
    if (when === 'before the press') await open();
    await press(named(m, 'Remove: You can add a recipe.'));
    if (when !== 'before the press') await open();
    await type(field(m, 'Change this sentence'), 'Half typed');
    await act(async () => { (button(m, 'Cancel') as any).focus(); });
    await m.answer();
    assert.ok(focused(m) === field(m, 'Change this sentence'));
    assert.equal(props(field(m, 'Change this sentence')).value, 'Half typed');
  });
}

test('after Remove the keyboard goes to the next Remove button when the line was closed during the wait', async (t) => {
  const m = await page(t);
  await press(named(m, 'Change: Your recipes are kept.'));
  await press(named(m, 'Remove: You can add a recipe.'));
  await press(button(m, 'Cancel'));
  await m.answer();
  assert.ok(focused(m) === named(m, 'Remove: Your recipes are kept.'));
});

test('an undecided part keeps its own reason on the write button', async (t) => {
  const m = await page(t, stateOf({ outdated: true, undecided: 1, can_make: false }));
  const write = button(m, 'Write them again');
  const reason = () => find(section(m), (n) => n.attributes.id === write.attributes['aria-describedby'])?.textContent;
  assert.equal(props(write).disabled, true);
  assert.equal(reason(), UNDECIDED);
  await press(button(m, 'Remove'));
  assert.equal(props(write).disabled, true);
  assert.equal(reason(), UNDECIDED);
  await m.answer();
});
