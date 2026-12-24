// Plan: the owner adds to what the app must have, finished parts stay in sight, and a done row can be dropped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { PlanItem, PlanItems } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a', 'Sign in');
const B = item('b', 'Reports', { slice: 2 });
const ADD = 'POST /api/projects/p1/plan-items';
const note = { code: 'plan_item_added', tech: 'plan item x added (tech)', plain: 'Added to the plan.' };

async function screen(t: TestContext, items: PlanItem[] = [A, B], o: { advanced?: boolean; dropped?: PlanItem[] } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const me = o.advanced ? { user: { id: 'u1', name: 'Owner' }, mode: 'advanced' as const, setup: 'guided' as const } : undefined;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  if (me) await act(async () => { setMe(me); });
  let now: PlanItems = { items, dropped: o.dropped ?? [] };
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', values: { name: 'Notch' } }], choices: { machines: [] } }));
  m.net.on('GET /api/plan', () => ({ goals: [], ideas: [], projects: [{ id: 'p1', name: 'Notch' }] }));
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  m.net.on('GET /api/projects/p1/plan-items', () => now);
  m.net.on(ADD, () => ({ id: 'x', changeId: 'c1', note }));
  const later = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  await act(async () => { refreshAll(); });
  await later();
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const button = (words: string) => byText(root, 'button', words);
  const click = async (b: Node_ | undefined) => { await press(b); await later(); };
  const form = () => find(root, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add to the plan');
  const radio = (words: string) => find(find(root, (n) => n.nodeName === 'LABEL' && n.textContent === words)!, (n) => n.nodeName === 'INPUT')!;
  const control = (label: string) => {
    const l = find(root, (n) => n.nodeName === 'LABEL' && n.textContent === label);
    return l && find(root, (n) => (n.nodeName === 'INPUT' || n.nodeName === 'SELECT') && n.attributes.id === (l.attributes.for ?? props(l).htmlFor));
  };
  const change = async (n: Node_, value?: string) => { await act(async () => { props(n).onChange({ target: { value } }); }); };
  const choose = (words: string) => change(radio(words));
  const type = (value: string) => change(control('What should it say?')!, value);
  const part = () => props(control('Which part?')!).value as string;
  const options = () => {
    const list: string[] = [];
    const walk = (n: Node_) => { if (n.nodeName === 'OPTION') list.push(n.textContent); else for (const c of n.childNodes ?? []) walk(c as unknown as Node_); };
    walk(control('Which part?')!);
    return list;
  };
  const send = async () => { const f = form()!; await act(async () => { props(f).onSubmit({ preventDefault() {}, currentTarget: f }); }); };
  const submit = async () => { await send(); await later(); };
  const open = () => click(button('Add to the plan'));
  const changes = () => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path, s.body]);
  return { ...m, root, labelled, button, click, later, form, radio, control, choose, change, type, part, options, send, submit, open, changes };
}
const active = () => (globalThis as any).document.activeElement as Node_ | null;
const sentBody = (kind: string, text: string, slice: number | null) => ['POST', '/api/projects/p1/plan-items', { kind, text, slice }];

test('each kind sends its kind, text and part, the whole app and a new part included', async (t) => {
  const m = await screen(t);
  const cases: [string, string | null, string, number | null][] = [
    ['Something the app has', null, 'part', 2],
    ['Something the app has', 'new', 'part', 3],
    ['Something the app has', '1', 'part', 1],
    ['A promise it must keep', null, 'promise', null],
    ['A promise it must keep', '2', 'promise', 2],
    ['A promise it must keep', 'new', 'promise', 3],
    ['Something not included', null, 'not_included', null],
  ];
  for (const [words, pick, kind, slice] of cases) {
    await m.open();
    await m.choose(words);
    if (pick !== null) await m.change(m.control('Which part?')!, pick);
    await m.type('  A wish  ');
    await m.submit();
    assert.deepEqual(m.changes().at(-1), sentBody(kind, 'A wish', slice), `${words} ${pick}`);
  }
  assert.equal(m.changes().length, cases.length);
});

test('the choices: the first of each kind, the parts offered and no part for what is not included', async (t) => {
  const m = await screen(t, [A, { ...B, state: 'done' }]);
  await m.open();
  assert.equal(props(m.radio('Something the app has')).checked, true);
  assert.equal(m.part(), '1'); // the highest part with something still open
  assert.deepEqual(m.options(), ['Part 1', 'Part 2', 'A new part (3)']);
  await m.choose('A promise it must keep');
  assert.equal(m.part(), 'whole');
  assert.deepEqual(m.options(), ['The whole app', 'Part 1', 'Part 2', 'A new part (3)']);
  await m.choose('Something not included');
  assert.equal(m.control('Which part?'), undefined);
  assert.equal(m.view().toLowerCase().includes('slice'), false);
});

test('with nothing open the new part is chosen first', async (t) => {
  const m = await screen(t, [{ ...A, state: 'done' }]);
  await m.open();
  assert.equal(m.part(), 'new');
});

for (const advanced of [false, true]) {
  test(`a blank text sends nothing, two quick presses send once, and Undo is offered (${advanced ? 'Advanced' : 'Simple'})`, async (t) => {
    const m = await screen(t, [A, B], { advanced });
    await m.open();
    await m.type('   ');
    assert.equal(m.button('Add')!.attributes.disabled, '');
    await m.submit();
    assert.deepEqual(m.changes(), []);
    let answer!: () => void;
    const held = new Promise<void>((r) => { answer = r; });
    m.net.on(ADD, async () => { await held; return { id: 'x', changeId: 'c1', note }; });
    await m.type('A wish');
    await m.send();
    await m.send();
    await act(async () => { answer(); });
    await m.later();
    assert.deepEqual(m.changes(), [sentBody('part', 'A wish', 2)]);
    assert.ok(m.view().includes(advanced ? note.tech : note.plain));
    assert.equal(m.view().includes(advanced ? note.plain : note.tech), false);
    assert.equal(m.form(), undefined);
    assert.ok(active() === m.button('Add to the plan'));
    m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
    await m.click(m.button('Undo'));
    assert.equal(m.changes().at(-1)![1], '/api/undo/c1');
  });
}

for (const advanced of [false, true]) {
  test(`a refusal is said in the ${advanced ? 'technical' : 'plain'} wording and keeps everything typed`, async (t) => {
    const m = await screen(t, [A, B], { advanced });
    const full = { error: 'The plan is full.', tech: 'plan_items open limit reached (409)', code: 'plan_items_full' };
    // A real page drops the keyboard when "Add" is switched off; the fake one has to be told.
    m.net.on(ADD, () => { (globalThis as any).document.activeElement = null; return json(409, full); });
    await m.open();
    await m.choose('A promise it must keep');
    await m.change(m.control('Which part?')!, '1');
    await m.type('Never lose data');
    await m.submit();
    assert.ok(m.view().includes(advanced ? full.tech : full.error));
    assert.equal(props(m.radio('A promise it must keep')).checked, true);
    assert.equal(m.part(), '1');
    assert.equal(props(m.control('What should it say?')!).value, 'Never lose data');
    assert.ok(active() === m.button('Add'));
  });
}

test('opening puts the keyboard on the chosen kind, and Cancel puts it back on "Add to the plan"', async (t) => {
  const m = await screen(t);
  await m.open();
  assert.ok(active() === m.radio('Something the app has'));
  await m.type('Half typed');
  await m.click(m.button('Cancel'));
  assert.equal(m.form(), undefined);
  assert.ok(active() === m.button('Add to the plan'));
  assert.deepEqual(m.changes(), []);
});

test('a finished group is under "Finished (1)" and a mixed one stays in its place', async (t) => {
  const items = [{ ...A, state: 'done' as const }, B, item('c', 'Export', { slice: 2, state: 'done' })];
  const m = await screen(t, items);
  assert.equal(m.view().includes('Sign in'), false);
  assert.match(m.view(), /Part 2Reports.*Export.*Finished \(1\)/);
  await m.click(m.button('Finished (1)'));
  assert.match(m.view(), /Finished \(1\)Part 1Sign inYou asked for thisDone/);
});

test('a done row has Drop, sent once with Undo, and no Change or move buttons', async (t) => {
  const m = await screen(t, [{ ...A, state: 'done' }, B]);
  await m.click(m.button('Finished (1)'));
  for (const name of ['Change', 'Move up', 'Move down']) assert.equal(m.labelled(`${name}: Sign in`), undefined, name);
  assert.match(m.labelled('Drop: Sign in')!.attributes.class, /\bmin-h-target\b/);
  m.net.on('POST /api/plan-items/a/drop', () => ({ changeId: 'c1', note: { code: 'plan_item_dropped', tech: 'dropped (tech)', plain: 'Dropped from the plan.' } }));
  await m.click(m.labelled('Drop: Sign in'));
  assert.deepEqual(m.changes(), [['POST', '/api/plan-items/a/drop', {}]]);
  assert.ok(m.button('Undo'));
});

test('a done row with a suggestion shows the reason, Drop and Keep, also beside open ones', async (t) => {
  const m = await screen(t, [{ ...A, state: 'done', dropSuggested: 'It is there twice.' }, item('c', 'Export')]);
  assert.match(m.view(), /Suggested: drop this\. It is there twice\./);
  assert.ok(m.labelled('Keep: Sign in'));
  assert.ok(m.labelled('Drop: Sign in'));
});

test('a project without items shows no form and no button', async (t) => {
  const m = await screen(t, []);
  assert.equal(m.button('Add to the plan'), undefined);
  assert.equal(m.form(), undefined);
});

test('a text that holds markup is shown as those characters, and no dialog opens', async (t) => {
  const m = await screen(t, [{ ...A, state: 'done', text: '<b>bold</b>' }]);
  await m.click(m.button('Finished (1)'));
  await m.open();
  await m.type('<b>new</b>');
  assert.ok(m.view().includes('<b>bold</b>'));
  assert.equal(find(m.box, (n) => n.nodeName === 'B'), undefined);
  assert.equal(dialogs(m.box).length, 0);
  await m.submit();
  assert.deepEqual(m.changes(), [sentBody('part', '<b>new</b>', 2)]);
  assert.equal(dialogs(m.box).length, 0);
});
