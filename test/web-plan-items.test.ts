// Plan: what the app must have. The items of one project by part, who asked, and reword, move, drop and open again, each
// made at once with Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan, PlanItem, PlanItems } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { SCOPE_KEY } = await import('../web/src/lib/scope.ts');

const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a/1', 'Sign in');
const B = item('b', 'Sign out', { askedBy: 'ai' });
const C = item('c', 'Reports', { slice: 2 });
const D = item('d', 'Never lose data', { kind: 'promise', slice: null });
const E = item('e', 'No phone app', { kind: 'not_included', slice: null });
const ITEMS: PlanItems = { items: [A, B, C, D, E], dropped: [] };
const goal = { id: 'g1', title: 'Live board', project: 'Notch', progress: { tech: 'none', plain: 'Not started' }, merged: 0, total: 0 };
const one = [{ id: 'p1', name: 'Notch' }];
const ADDRESS = '/api/projects/p1/plan-items';
const done = () => ({ changeId: 'c1', note: { code: 'plan_item_changed', tech: 'plan item changed (tech)', plain: 'The plan is changed.' } });

interface Options { items?: PlanItems; goals?: Plan['goals']; projects?: Plan['projects']; saved?: Record<string, string>; advanced?: boolean; answer?: () => Response | object }

async function screen(t: TestContext, o: Options = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const me = o.advanced ? { user: { id: 'u1', name: 'Owner' }, mode: 'advanced' as const, setup: 'guided' as const } : undefined;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved: o.saved, me });
  let now = o.items ?? ITEMS;
  const projects = o.projects ?? one;
  const plan = (): Plan => ({ goals: o.goals ?? [goal], ideas: [], projects });
  m.net.on('GET /api/projects', () => ({ projects: projects.map((p) => ({ id: p.id, values: { name: p.name } })), choices: { machines: [] } }));
  for (const q of ['', '?project=p1']) {
    m.net.on(`GET /api/plan${q}`, plan);
    m.net.on(`GET /api/queue${q}`, () => ({ tasks: [] }));
  }
  m.net.on(`GET ${ADDRESS}`, o.answer ?? (() => now));
  openStream();
  const later = async () => {
    // A read that a change asks for starts a moment later.
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  await act(async () => { refreshAll(); });
  await later();
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const button = (words: string) => byText(root, 'button', words);
  const click = async (b: Node_ | undefined) => { await press(b); await later(); };
  const answers = (route: string, next: PlanItems) => m.net.on(route, () => { now = next; return done(); });
  const heading = () => find(root, (n) => n.nodeName === 'H2' && n.textContent === 'What the app must have');
  const field = () => {
    const label = find(root, (n) => n.nodeName === 'LABEL' && n.textContent === 'What it should say');
    return label && find(root, (n) => n.nodeName === 'INPUT' && n.attributes.id === (label.attributes.for ?? props(label).htmlFor));
  };
  const type = async (value: string) => { await act(async () => { props(field()!).onChange({ target: { value } }); }); };
  /** Sends the form without waiting for the answer. */
  const send = async () => {
    const form = find(root, (n) => n.nodeName === 'FORM' && n.textContent.includes('What it should say'))!;
    await act(async () => { props(form).onSubmit({ preventDefault() {}, currentTarget: form }); });
  };
  const submit = async () => { await send(); await later(); };
  const changes = () => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path, s.body]);
  const asked = () => m.net.sent.filter((s) => s.path.includes('plan-items') && s.method === 'GET').length;
  return { ...m, root, labelled, button, click, answers, heading, field, type, send, submit, changes, asked, later };
}
const active = () => (globalThis as any).document.activeElement as Node_ | null;

for (const advanced of [false, true]) {
  test(`the items stand in groups, in order, with who asked (${advanced ? 'Advanced' : 'Simple'})`, async (t) => {
    const m = await screen(t, { advanced, items: { items: [A, { ...B, state: 'done' }, C, D, E], dropped: [] } });
    assert.match(m.view(), /What the app must have 5Part 1Sign inYou asked for thisChange.*Sign outThe AI added thisDoneDropPart 2Reports.*The whole appNever lose data.*Not includedNo phone app/);
    assert.equal(m.labelled('Change: Sign out'), undefined);
    for (const name of ['Change', 'Move up', 'Move down', 'Drop']) assert.match(m.labelled(`${name}: Sign in`)!.attributes.class, /\bmin-h-target\b/);
    assert.equal(m.labelled('Move up: Sign in')!.attributes.disabled, '');
    assert.equal(m.labelled('Move down: Sign in')!.attributes.disabled, undefined);
    assert.equal(m.labelled('Move down: Reports')!.attributes.disabled, '');
    assert.equal(dialogs(m.box).length, 0);
    m.answers('PATCH /api/plan-items/a%2F1', ITEMS);
    await m.click(m.labelled('Change: Sign in'));
    await m.type('Log in');
    await m.submit();
    const [said, unsaid] = advanced ? ['plan item changed (tech)', 'The plan is changed.'] : ['The plan is changed.', 'plan item changed (tech)'];
    assert.ok(m.view().includes(said), said);
    assert.equal(m.view().includes(unsaid), false, unsaid);
  });
}

test('a group with nothing open is left out', async (t) => {
  const m = await screen(t, { items: { items: [{ ...A, state: 'done' }, C], dropped: [] } });
  assert.equal(m.view().includes('Part 1'), false);
  assert.match(m.view(), /Part 2/);
});

test('a project without items has no section', async (t) => {
  const m = await screen(t, { items: { items: [], dropped: [] } });
  assert.equal(m.view().includes('What the app must have'), false);
  assert.equal(m.asked() > 0, true);
});

test("with several projects and 'All projects' nothing is asked", async (t) => {
  const m = await screen(t, { projects: [...one, { id: 'p2', name: 'Other' }] });
  assert.equal(m.asked(), 0);
  assert.equal(m.view().includes('What the app must have'), false);
});

test('with several projects and one chosen, its items are shown', async (t) => {
  const m = await screen(t, { projects: [...one, { id: 'p2', name: 'Other' }], saved: { [SCOPE_KEY]: 'p1' } });
  assert.match(m.view(), /What the app must have/);
  assert.match(m.view(), /Sign in/);
});

test('Change sends the new text once and offers Undo, and the keyboard returns to "Change"', async (t) => {
  const m = await screen(t);
  m.answers('PATCH /api/plan-items/a%2F1', { ...ITEMS, items: [{ ...A, text: 'Log in' }, B, C, D, E] });
  await m.click(m.labelled('Change: Sign in'));
  await m.type('  Log in  ');
  await m.submit();
  assert.deepEqual(m.changes(), [['PATCH', '/api/plan-items/a%2F1', { text: 'Log in' }]]);
  assert.equal(m.field(), undefined);
  assert.match(m.view(), /The plan is changed\./);
  assert.ok(active() === m.labelled('Change: Log in'));
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
  await m.click(m.button('Undo'));
  assert.equal(m.changes().at(-1)![1], '/api/undo/c1');
});

test('a blank text sends nothing, and Cancel gives the keyboard back to "Change"', async (t) => {
  const m = await screen(t);
  await m.click(m.labelled('Change: Sign in'));
  await m.type('   ');
  await m.submit();
  assert.deepEqual(m.changes(), []);
  assert.ok(m.field());
  await m.click(m.button('Cancel'));
  assert.equal(m.field(), undefined);
  assert.ok(active() === m.labelled('Change: Sign in'));
});

test('a refusal keeps the typed text', async (t) => {
  const m = await screen(t);
  // A real page drops the keyboard when "Save" is switched off; the fake one has to be told.
  m.net.on('PATCH /api/plan-items/a%2F1', () => { (globalThis as any).document.activeElement = null; return json(400, { error: 'Make it shorter. Nothing was changed.' }); });
  await m.click(m.labelled('Change: Sign in'));
  await m.type('A very long wish');
  await m.submit();
  assert.match(m.view(), /Make it shorter\. Nothing was changed\./);
  assert.equal(props(m.field()!).value, 'A very long wish');
  assert.ok(active() === m.button('Save'));
});

/** A "Save" of "Sign in" that the server has not answered yet. */
async function saving(t: TestContext, answer: () => Response | object) {
  const m = await screen(t);
  let go!: () => void;
  const held = new Promise<void>((r) => { go = r; });
  m.net.on('PATCH /api/plan-items/a%2F1', async () => { await held; return answer(); });
  await m.click(m.labelled('Change: Sign in'));
  await m.type('Log in');
  await m.send();
  const input = () => m.field()!.attributes;
  return { ...m, input, answered: async () => { await act(async () => { go(); }); await m.later(); } };
}
const off = (n: Node_ | undefined) => n!.attributes.disabled === '';
const readOnly = (attributes: Record<string, string>) => Object.keys(attributes).some((k) => k.toLowerCase() === 'readonly');

for (const [name, answer] of [['saved', done], ['refused', () => json(400, { error: 'Make it shorter.' })]] as const) {
  test(`while a change is saved nothing else can be typed over it, and it is ${name}`, async (t) => {
    const m = await saving(t, answer);
    for (const text of ['Sign in', 'Sign out']) assert.ok(off(m.labelled(`Change: ${text}`)), text);
    assert.ok(off(m.button('Cancel')));
    assert.ok(readOnly(m.input()));
    await m.answered();
    assert.equal(off(m.labelled('Change: Sign out')), false);
    if (name === 'saved') {
      assert.equal(m.field(), undefined);
      assert.ok(active() === m.labelled('Change: Sign in'));
    } else {
      assert.equal(props(m.field()!).value, 'Log in');
      assert.equal(readOnly(m.input()), false);
    }
  });
}

test('a keyboard put elsewhere while a change is saved stays there', async (t) => {
  const m = await saving(t, done);
  const elsewhere = m.heading()!;
  (elsewhere as any).focus();
  await m.answered();
  assert.equal(m.field(), undefined);
  assert.ok(active() === elsewhere);
});

test('a move sends one request however often it is pressed, and the keyboard follows the item', async (t) => {
  const m = await screen(t);
  let answer!: () => void;
  const held = new Promise<void>((r) => { answer = r; });
  let now = ITEMS;
  m.net.on(`GET ${ADDRESS}`, () => now);
  m.net.on('POST /api/plan-items/a%2F1/move', async () => { await held; now = { ...ITEMS, items: [B, A, C, D, E] }; return done(); });
  const down = m.labelled('Move down: Sign in')!;
  await press(down);
  await press(down);
  await act(async () => { answer(); });
  await m.later();
  assert.deepEqual(m.changes(), [['POST', '/api/plan-items/a%2F1/move', { dir: 'down' }]]);
  // Last in its group now, so "Move down" is off and the keyboard is on "Move up".
  assert.ok(active() === m.labelled('Move up: Sign in'));
  assert.match(m.view(), /Undo/);
});

test('Drop sends once, offers Undo and moves the keyboard to the heading; Open again does the same', async (t) => {
  const m = await screen(t);
  m.answers('POST /api/plan-items/a%2F1/drop', { items: [B, C, D, E], dropped: [{ ...A, state: 'dropped' }] });
  await m.click(m.labelled('Drop: Sign in'));
  assert.ok(active() === m.heading());
  assert.match(m.view(), /Undo/);
  assert.ok(m.button('Dropped (1)'));
  assert.equal(m.labelled('Open again: Sign in'), undefined);
  await m.click(m.button('Dropped (1)'));
  m.answers('POST /api/plan-items/a%2F1/open', ITEMS);
  await m.click(m.labelled('Open again: Sign in'));
  assert.ok(active() === m.heading());
  assert.match(m.view(), /Undo/);
  assert.deepEqual(m.changes(), [['POST', '/api/plan-items/a%2F1/drop', {}], ['POST', '/api/plan-items/a%2F1/open', {}]]);
});

test('a refused drop says why and keeps the keyboard on the button', async (t) => {
  const m = await screen(t);
  m.net.on('POST /api/plan-items/a%2F1/drop', () => json(403, { error: 'Only you can drop something from the plan.' }));
  await m.click(m.labelled('Drop: Sign in'));
  assert.match(m.view(), /Only you can drop something from the plan\./);
  assert.ok(active() === m.labelled('Drop: Sign in'));
});

test('a suggestion to drop shows its reason and changes nothing by itself', async (t) => {
  const m = await screen(t, { items: { items: [{ ...A, dropSuggested: 'It is the same as another line.' }], dropped: [] } });
  assert.match(m.view(), /Suggested: drop this\. It is the same as another line\./);
  assert.ok(m.labelled('Drop: Sign in'));
  assert.deepEqual(m.changes(), []);
});

test("a project with items and nothing else does not say 'Nothing to plan yet.'", async (t) => {
  const m = await screen(t, { goals: [] });
  assert.equal(m.view().includes('Nothing to plan yet.'), false);
  assert.match(m.view(), /What the app must have/);
});

test('an item that holds markup is shown as those characters', async (t) => {
  const m = await screen(t, { items: { items: [{ ...A, text: '<b>bold</b>' }], dropped: [] } });
  assert.ok(m.view().includes('<b>bold</b>'));
  assert.equal(find(m.box, (n) => n.nodeName === 'B'), undefined);
});

test('a failed read is one sentence with "Load again", and the rest of Plan stays', async (t) => {
  let fail = true;
  const m = await screen(t, { answer: () => (fail ? json(500, { error: 'Something went wrong.' }) : ITEMS) });
  assert.match(m.view(), /could not be loaded/);
  assert.match(m.view(), /Live board/);
  fail = false;
  await m.click(m.button('Load again'));
  assert.match(m.view(), /Sign in/);
  assert.equal(m.view().includes('could not be loaded'), false);
});

test('E-ink has pages of a long group', async (t) => {
  const many = Array.from({ length: 7 }, (_, i) => item(`n${i}`, `Thing ${i}`));
  const m = await screen(t, { items: { items: many, dropped: [] }, saved: { 'vibmngr-appearance': 'eink' } });
  assert.ok(m.labelled('Change: Thing 4'));
  assert.equal(m.labelled('Change: Thing 5'), undefined);
  await m.click(m.button('Next page'));
  assert.ok(m.labelled('Change: Thing 5'));
});

test('a stream message "plan" reads the items again', async (t) => {
  const m = await screen(t);
  const before = m.asked();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'plan' }) }); });
  await m.later();
  assert.equal(m.asked(), before + 1);
});
