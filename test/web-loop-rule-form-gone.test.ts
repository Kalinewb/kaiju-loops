// The rule form says why no area can be chosen, asks "several times" without a placeholder letter, and when the rule
// being edited is removed it says so where the form was instead of disappearing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

const RULE = { id: 'r1', sort: 1, match: { area: 'payments' }, personId: 'p-eng', tier: 'strong', thenPersonId: null,
  labelPlain: 'Payments → Engineer on Stronger', labelTech: 'area:payments → strong' };
const PEOPLE = '/api/projects/p1/people';
const AREAS = '/api/projects/p1/areas';
const ANSWERS: Record<string, object> = {
  '/api/loops/p1/settings': { values: { preset_id: 'product', goal: 'steady', engineers_max: 2 }, choices: { presets: [{ value: 'product', label: 'Product team' }] } },
  '/api/projects': { projects: [{ id: 'p1', setup_state: 'ready', values: { stage: 'development' } }], choices: { machines: [] } },
  '/api/projects/p1/approvals': { approvals: ['high_risk'] },
  '/api/projects/p1/checks': { static: [], full: [], timeout_s: 600 },
  '/api/projects/p1/rules': { rules: [RULE] },
  [PEOPLE]: { people: [{ id: 'p-eng', name: 'Engineer' }], choices: { providers: [] } },
  [AREAS]: { areas: [{ id: 'a1', name: 'login', globs: ['src/auth/**'] }, { id: 'a2', name: 'payments', globs: ['pay/**'] }] },
};
const EDIT = `Edit: ${RULE.labelPlain}`;
const REMOVE = `Remove: ${RULE.labelPlain}`;
const RULES = '/api/projects/p1/rules';
const LOADING = 'The sensitive areas are still loading. Save again in a moment.';
const FAILED = 'The sensitive areas cannot be read, so none can be chosen. Press "Try again" under "Which area".';
const GONE = 'This rule was removed, so there is nothing left to change. What you typed was not saved.';
const WHO = 'Choose who gets the task.';

type Answer = (url: string) => object | Response | Promise<object | Response>;

async function loop(t: TestContext, answer: Answer = (url) => ANSWERS[url]!) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  for (const url of Object.keys(ANSWERS)) m.net.on(`GET ${url}`, () => answer(url) as object);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  return Object.assign(m, { go: (to: string) => act(async () => { await router.navigate(to); }) });
}
/** Answers for `url` wait until `release` is called. */
function held(url: string) {
  let release: () => void = () => {};
  const wait = new Promise<void>((done) => { release = done; });
  const answer: Answer = (u) => (u === url ? wait.then(() => ANSWERS[u]!) : ANSWERS[u]!);
  return { answer, release: () => act(async () => { release(); }) };
}
/** Reads of `url` fail while `down` is true. */
function failing(url: string) {
  const state: { down: boolean; answer: Answer } = { down: true, answer: (u) => (state.down && u === url ? json(500, { error: 'Away.' }) : ANSWERS[u]!) };
  return state;
}
type M = Awaited<ReturnType<typeof loop>>;
const all = (box: Node_) => box.all() as Node_[];
const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label))!;
const form = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const box = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-label'] === name)!;
const labelled = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label);
  return l && find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const set = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const sent = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');
const recorded = () => ({ changeId: null, note: { code: 'x', tech: 'x', plain: 'Saved.' } });
const alerts = (f: Node_) => all(f).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent);
const add = (m: M) => form(m, 'Add a rule');
const submit = async (m: M, f: Node_, label = 'Add this rule') => { await press(byText(f, 'button', label)); await m.settle(); };
/** Presses save while a read is held, when the screen cannot settle. */
const submitNow = (f: Node_) => press(byText(f, 'button', 'Add this rule'));
/** A new rule for a sensitive area, with a person chosen. */
async function newAreaRule(m: M) {
  await press(button(m, 'Add a rule'));
  await set(labelled(add(m), 'When')!, 'area');
  await set(labelled(add(m), 'Give it to')!, 'p-eng');
  await set(labelled(add(m), 'On')!, 'strong');
}
/** The rules as the server holds them now, which a `loops` message makes the screen read again. */
async function withRules(t: TestContext) {
  const state = { rules: [RULE] as object[] };
  const m = await loop(t, (u) => (u === RULES ? { rules: state.rules } : ANSWERS[u]!));
  openStream();
  await m.settle();
  const announce = async () => {
    await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
    await m.settle();
  };
  return { m, state, announce };
}

test('saving a new area rule while the areas load says so, sends nothing and keeps what was typed', async (t) => {
  const areas = held(AREAS);
  const m = await loop(t, areas.answer);
  m.net.on(`POST ${RULES}`, recorded);
  await newAreaRule(m);
  await submitNow(add(m));
  assert.deepEqual(alerts(add(m)), [LOADING]);
  assert.equal(sent(m).length, 0);
  assert.equal(props(labelled(add(m), 'When')!).value, 'area');
  assert.equal(props(labelled(add(m), 'Give it to')!).value, 'p-eng');
  assert.equal(props(labelled(add(m), 'On')!).value, 'strong');
  assert.equal(dialogs(m.box).length, 0);
  await areas.release();
  await m.settle();
  assert.deepEqual(alerts(add(m)), [], 'the sentence goes when the areas arrive');
  await submit(m, add(m));
  assert.equal(sent(m).length, 1);
  assert.deepEqual(sent(m)[0]!.body.match, { area: 'login' });
});

test('after a failed read of the areas the sentence names the fix, and goes when "Try again" brings them', async (t) => {
  const areas = failing(AREAS);
  const m = await loop(t, areas.answer);
  m.net.on(`POST ${RULES}`, recorded);
  await m.settle();
  await newAreaRule(m);
  await submit(m, add(m));
  assert.deepEqual(alerts(add(m)), [FAILED]);
  assert.equal(sent(m).length, 0);
  assert.equal(props(labelled(add(m), 'Give it to')!).value, 'p-eng');
  assert.equal(props(labelled(add(m), 'On')!).value, 'strong');
  areas.down = false;
  await press(byText(add(m), 'button', 'Try again'));
  await m.settle();
  assert.deepEqual(alerts(add(m)), []);
  await submit(m, add(m));
  assert.deepEqual(sent(m)[0]!.body.match, { area: 'login' });
  assert.equal(dialogs(m.box).length, 0);
});

test('another refusal stays when the areas arrive', async (t) => {
  const areas = held(AREAS);
  const m = await loop(t, areas.answer);
  await press(button(m, 'Add a rule'));
  await submitNow(add(m));
  assert.deepEqual(alerts(add(m)), [WHO]);
  await set(labelled(add(m), 'When')!, 'area');
  await areas.release();
  await m.settle();
  assert.deepEqual(alerts(add(m)), [WHO]);
  assert.equal(sent(m).length, 0);
  assert.equal(dialogs(m.box).length, 0);
});

test('the failed choice reads "several times", holds no placeholder letter and saves the number', async (t) => {
  const m = await loop(t);
  m.net.on(`POST ${RULES}`, recorded);
  await press(button(m, 'Add a rule'));
  assert.ok(byText(add(m), 'option', 'A task that failed several times'));
  await set(labelled(add(m), 'When')!, 'failed');
  assert.equal(add(m).textContent.includes(' N '), false);
  await set(labelled(add(m), 'How many times')!, '3');
  await set(labelled(add(m), 'Give it to')!, 'p-eng');
  await submit(m, add(m));
  assert.deepEqual(sent(m)[0]!.body.match, { failedMin: 3 });
  assert.ok(String(sent(m)[0]!.body.labelPlain).startsWith('A task that failed 3 or more times'));
  assert.equal(dialogs(m.box).length, 0);
});

test('a rule removed elsewhere while edited: a box says so, "Close" takes it away and "Add a rule" still opens', async (t) => {
  const { m, state, announce } = await withRules(t);
  await press(button(m, EDIT));
  await set(labelled(form(m, 'Edit a rule'), 'On')!, 'standard');
  state.rules = [];
  await announce();
  assert.ok(form(m, 'Edit a rule') === undefined);
  const gone = box(m, 'Edit a rule');
  assert.ok(gone, 'the box');
  assert.equal(find(gone, (n) => n.attributes.role === 'status')!.textContent, GONE);
  const page = m.view();
  assert.ok(page.indexOf('Who gets what') < page.indexOf(GONE) && page.indexOf(GONE) < page.indexOf('What waits for your OK'), 'directly under the rules');
  assert.equal(dialogs(m.box).length, 0);
  await press(byText(gone, 'button', 'Close'));
  assert.ok(box(m, 'Edit a rule') === undefined);
  await press(button(m, 'Add a rule'));
  assert.ok(add(m));
});

test('"Remove" on the rule being edited shows the box, and when the rule is back so is its form, as stored', async (t) => {
  const { m, state, announce } = await withRules(t);
  m.net.on('DELETE /api/rules/r1', () => { state.rules = []; return recorded(); });
  await press(button(m, EDIT));
  await set(labelled(form(m, 'Edit a rule'), 'On')!, 'standard');
  await press(button(m, REMOVE));
  // Every change makes the screen read again a moment later.
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  await m.settle();
  assert.ok(box(m, 'Edit a rule')?.textContent.startsWith(GONE));
  assert.equal(dialogs(m.box).length, 0);
  state.rules = [RULE];
  await announce();
  assert.ok(box(m, 'Edit a rule') === undefined);
  const f = form(m, 'Edit a rule');
  assert.equal(props(labelled(f, 'Which area')!).value, 'payments');
  assert.equal(props(labelled(f, 'Give it to')!).value, 'p-eng');
  assert.equal(props(labelled(f, 'On')!).value, 'strong');
  assert.equal(dialogs(m.box).length, 0);
});

test('after a save the box never shows, even when the rule is removed later', async (t) => {
  const { m, state, announce } = await withRules(t);
  m.net.on('PATCH /api/rules/r1', recorded);
  await press(button(m, EDIT));
  await set(labelled(form(m, 'Edit a rule'), 'On')!, 'standard');
  await submit(m, form(m, 'Edit a rule'), 'Save this rule');
  assert.equal(sent(m).length, 1);
  assert.equal(m.view().includes(GONE), false);
  state.rules = [];
  await announce();
  assert.equal(m.view().includes(GONE), false);
  assert.equal(dialogs(m.box).length, 0);
});

test("going to another project's loop with \"Edit\" open does not say its rule was removed", async (t) => {
  const m = await loop(t);
  m.net.on('GET /api/projects/p2/rules', () => ({ rules: [] }));
  await press(button(m, EDIT));
  await m.go('/projects/p2/loop');
  await m.settle();
  assert.ok(box(m, 'Edit a rule') === undefined);
  assert.ok(form(m, 'Edit a rule') === undefined);
  assert.equal(m.view().includes(GONE), false);
});
