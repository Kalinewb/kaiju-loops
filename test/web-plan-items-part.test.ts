// Plan: the owner moves an item to another part with "Change", and a dropped item says which part it was in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { PLAN_ITEM_TEXT_MAX } from '../shared/plan.ts';
import type { PlanItem, PlanItems } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a', 'Sign in');
const B = item('b', 'Reports', { slice: 2 });
const P = item('p', 'Never lose data', { kind: 'promise', slice: null });
const N = item('n', 'No phone app', { kind: 'not_included', slice: null });
const PATCH = 'PATCH /api/plan-items/a';
const note = { code: 'plan_item_changed', tech: 'plan item changed (tech)', plain: 'The plan is changed.' };
const done = () => ({ changeId: 'c1', note });

async function screen(t: TestContext, o: { items?: PlanItem[]; dropped?: PlanItem[]; saved?: Record<string, string> } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved: o.saved });
  let now: PlanItems = { items: o.items ?? [A, B, P, N], dropped: o.dropped ?? [] };
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', values: { name: 'Notch' } }], choices: { machines: [] } }));
  m.net.on('GET /api/plan', () => ({ goals: [], ideas: [], projects: [{ id: 'p1', name: 'Notch' }] }));
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  m.net.on('GET /api/projects/p1/plan-items', () => now);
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
  const control = (label: string) => {
    const l = find(root, (n) => n.nodeName === 'LABEL' && n.textContent === label);
    return l && find(root, (n) => (n.nodeName === 'INPUT' || n.nodeName === 'SELECT') && n.attributes.id === (l.attributes.for ?? props(l).htmlFor));
  };
  const change = async (label: string, value: string) => { await act(async () => { props(control(label)!).onChange({ target: { value } }); }); };
  const type = (value: string) => change('What it should say', value);
  const pick = (value: string) => change('Which part?', value);
  const part = () => props(control('Which part?')!).value as string;
  const options = () => {
    const list: string[] = [];
    const walk = (n: Node_) => { if (n.nodeName === 'OPTION') list.push(n.textContent); else for (const c of n.childNodes ?? []) walk(c as unknown as Node_); };
    walk(control('Which part?')!);
    return list;
  };
  const submit = async () => {
    const form = find(root, (n) => n.nodeName === 'FORM' && n.textContent.includes('What it should say'))!;
    await act(async () => { props(form).onSubmit({ preventDefault() {}, currentTarget: form }); });
    await later();
  };
  /** The server accepts the change, and the next read shows these items. A real page drops the keyboard when "Save" is
   * switched off; the fake one has to be told. */
  const answers = (route: string, items: PlanItem[]) => m.net.on(route, () => {
    (globalThis as any).document.activeElement = null;
    now = { ...now, items };
    return done();
  });
  const heading = () => find(root, (n) => n.nodeName === 'H2' && n.textContent === 'What the app must have');
  const changes = () => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path, s.body]);
  return { ...m, root, labelled, button, click, control, type, pick, part, options, submit, answers, heading, changes };
}
const active = () => (globalThis as any).document.activeElement as Node_ | null;

test('only what changed is sent: the part, the text and the part, or the text', async (t) => {
  const cases: [string | null, string | null, object][] = [
    [null, '2', { slice: 2 }],
    ['Log in', '2', { text: 'Log in', slice: 2 }],
    ['Log in', null, { text: 'Log in' }],
    ['Log in', '1', { text: 'Log in' }],
  ];
  for (const [text, slice, body] of cases) {
    await t.test(JSON.stringify(body), async (t) => {
      const m = await screen(t);
      m.net.on(PATCH, done);
      await m.click(m.labelled('Change: Sign in'));
      assert.equal(m.part(), '1');
      if (text) await m.type(text);
      if (slice) await m.pick(slice);
      await m.submit();
      assert.deepEqual(m.changes(), [['PATCH', '/api/plan-items/a', body]]);
    });
  }
});

test('a promise moves to a part and back to the whole app', async (t) => {
  const m = await screen(t);
  const route = 'PATCH /api/plan-items/p';
  m.answers(route, [A, B, { ...P, slice: 2 }, N]);
  await m.click(m.labelled('Change: Never lose data'));
  assert.equal(m.part(), 'whole');
  assert.deepEqual(m.options(), ['The whole app', 'Part 1', 'Part 2', 'A new part (3)']);
  await m.pick('2');
  await m.submit();
  m.answers(route, [A, B, P, N]);
  await m.click(m.labelled('Change: Never lose data'));
  assert.equal(m.part(), '2');
  await m.pick('whole');
  await m.submit();
  assert.deepEqual(m.changes().map((c) => c[2]), [{ slice: 2 }, { slice: null }]);
});

test('a part has no choice "The whole app", and what is not included has no "Which part?"', async (t) => {
  const m = await screen(t);
  await m.click(m.labelled('Change: Sign in'));
  assert.deepEqual(m.options(), ['Part 1', 'Part 2', 'A new part (3)']);
  await m.click(m.labelled('Change: No phone app'));
  assert.ok(m.control('What it should say'));
  assert.equal(m.control('Which part?'), undefined);
  assert.equal(m.view().toLowerCase().includes('slice'), false);
});

test('"A new part" has the number after the highest one, the dropped items counted', async (t) => {
  const m = await screen(t, { dropped: [item('d', 'Export', { slice: 7, state: 'dropped' })] });
  m.net.on(PATCH, done);
  await m.click(m.labelled('Change: Sign in'));
  assert.equal(m.options().at(-1), 'A new part (8)');
  await m.pick('new');
  await m.submit();
  assert.deepEqual(m.changes(), [['PATCH', '/api/plan-items/a', { slice: 8 }]]);
});

test('after a move the row is in its new group with the keyboard on its "Change", and Undo is offered', async (t) => {
  const m = await screen(t);
  m.answers(PATCH, [B, { ...A, slice: 2 }, P, N]);
  await m.click(m.labelled('Change: Sign in'));
  await m.pick('2');
  await m.submit();
  assert.match(m.view(), /Part 2Reports.*Sign in.*The whole app/);
  assert.equal(m.view().includes('Part 1'), false);
  assert.equal(m.control('What it should say'), undefined);
  assert.ok(active() === m.labelled('Change: Sign in'));
  assert.match(m.view(), /The plan is changed\./);
  assert.ok(m.button('Undo'));
});

test('nothing changed: nothing is sent and the form closes', async (t) => {
  const m = await screen(t);
  await m.click(m.labelled('Change: Sign in'));
  await m.pick('2');
  await m.pick('1');
  await m.submit();
  assert.deepEqual(m.changes(), []);
  assert.equal(m.control('What it should say'), undefined);
  assert.ok(active() === m.labelled('Change: Sign in'));
});

test('a refusal keeps the text and the chosen part, and the keyboard is on "Save"', async (t) => {
  const m = await screen(t);
  m.net.on(PATCH, () => { (globalThis as any).document.activeElement = null; return json(409, { error: 'Nothing was changed.' }); });
  await m.click(m.labelled('Change: Sign in'));
  await m.type('Log in');
  await m.pick('new');
  await m.submit();
  assert.match(m.view(), /Nothing was changed\./);
  assert.equal(props(m.control('What it should say')!).value, 'Log in');
  assert.equal(m.part(), 'new');
  assert.ok(active() === m.button('Save'));
});

test('a dropped row says which part it was in', async (t) => {
  const dropped = [
    item('d1', 'Export', { slice: 2, state: 'dropped' }),
    item('d2', 'Stay fast', { kind: 'promise', slice: null, state: 'dropped' }),
    item('d3', 'No ads', { kind: 'not_included', slice: null, state: 'dropped' }),
  ];
  const m = await screen(t, { items: [A], dropped });
  await m.click(m.button('Dropped (3)'));
  assert.match(m.view(), /ExportYou asked for thisPart 2Open again/);
  assert.match(m.view(), /Stay fastYou asked for thisThe whole appOpen again/);
  assert.match(m.view(), /No adsYou asked for thisNot includedOpen again/);
});

test('the field has the same maximum length as adding, and the controls are tall enough', async (t) => {
  const m = await screen(t);
  await m.click(m.labelled('Change: Sign in'));
  const field = m.control('What it should say')!;
  assert.equal(String(props(field).maxLength), String(PLAN_ITEM_TEXT_MAX));
  for (const words of ['Save', 'Cancel']) assert.match(m.button(words)!.attributes.class, /\bmin-h-target\b/);
});

test('in E-ink, an item that moves to another page gives the keyboard to the heading', async (t) => {
  const many = Array.from({ length: 5 }, (_, i) => item(`n${i}`, `Thing ${i}`, { slice: 2 }));
  const m = await screen(t, { items: [A, ...many], saved: { 'vibmngr-appearance': 'eink' } });
  m.answers(PATCH, [...many, { ...A, slice: 2 }]);
  await m.click(m.labelled('Change: Sign in'));
  await m.pick('2');
  await m.submit();
  assert.equal(m.labelled('Change: Sign in'), undefined);
  assert.ok(active() === m.heading());
});
