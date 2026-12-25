// "Add a rule" and "Edit" always answer: while the people are not read a box says so where the form will be, and while
// the sensitive areas are not read the form says so instead of offering an empty box, keeping what was chosen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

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
const LOADING = 'Loading the people. The form opens when they are here.';
const FAILED = 'The form needs the list of people, and it cannot be read.';

type Answer = (url: string) => object | Response | Promise<object | Response>;

async function loop(t: TestContext, answer: Answer = (url) => ANSWERS[url]!) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(Fragment, null, createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/team'] });
  const m = await mount(t, () => createElement(Later));
  for (const url of Object.keys(ANSWERS)) m.net.on(`GET ${url}`, () => answer(url) as object);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  return m;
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
const reads = (m: M, url: string) => m.net.sent.filter((s) => s.method === 'GET' && s.path === url).length;
const recorded = () => ({ changeId: null, note: { code: 'x', tech: 'x', plain: 'Saved.' } });

for (const [press_, name] of [['Add a rule', 'Add a rule'], [EDIT, 'Edit a rule']] as const) {
  test(`${name}: pressed while the people load, a box answers under the rules and the form opens by itself`, async (t) => {
    const people = held(PEOPLE);
    const m = await loop(t, people.answer);
    await press(button(m, press_));
    const waiting = box(m, name);
    assert.ok(waiting, 'the box');
    assert.equal(waiting.textContent, LOADING);
    assert.ok(find(waiting, (n) => n.attributes.role === 'status'));
    assert.equal(all(waiting).some((n) => n.attributes.role === 'alert'), false);
    const page = m.view();
    assert.ok(page.indexOf('Who gets what') < page.indexOf(LOADING) && page.indexOf(LOADING) < page.indexOf('Your own presets'), 'directly under the rules');
    assert.equal(dialogs(m.box).length, 0);
    await people.release();
    await m.settle();
    assert.ok(box(m, name) === undefined, 'the box is gone');
    const f = form(m, name);
    assert.ok(f, 'the form opened without another press');
    if (name === 'Edit a rule') {
      assert.equal(props(labelled(f, 'Which area')!).value, 'payments');
      assert.equal(props(labelled(f, 'Give it to')!).value, 'p-eng');
      assert.equal(props(labelled(f, 'On')!).value, 'strong');
    }
    assert.equal(dialogs(m.box).length, 0);
  });
}

test('after a failed read the box says so, keeps one alert, and "Try again" reads once and opens the form', async (t) => {
  const people = failing(PEOPLE);
  const m = await loop(t, people.answer);
  await m.settle();
  await press(button(m, 'Add a rule'));
  const waiting = box(m, 'Add a rule');
  assert.ok(waiting.textContent.startsWith(FAILED));
  assert.equal(all(m.box).filter((n) => n.attributes.role === 'alert').length, 1);
  assert.equal(dialogs(m.box).length, 0);
  people.down = false;
  const before = reads(m, PEOPLE);
  await press(byText(waiting, 'button', 'Try again'));
  await m.settle();
  assert.equal(reads(m, PEOPLE), before + 1);
  assert.ok(form(m, 'Add a rule'));
});

test('"Close" takes the box away', async (t) => {
  const m = await loop(t, failing(PEOPLE).answer);
  await m.settle();
  await press(button(m, EDIT));
  await press(byText(box(m, 'Edit a rule'), 'button', 'Close'));
  assert.ok(box(m, 'Edit a rule') === undefined);
  assert.ok(form(m, 'Edit a rule') === undefined);
  assert.equal(dialogs(m.box).length, 0);
});

test('failed areas: a sentence and no text box, and "Try again" brings the list', async (t) => {
  const areas = failing(AREAS);
  const m = await loop(t, areas.answer);
  await m.settle();
  await press(button(m, 'Add a rule'));
  await set(labelled(form(m, 'Add a rule'), 'When')!, 'area');
  const f = form(m, 'Add a rule');
  assert.ok(f.textContent.includes('The sensitive areas cannot be read.'));
  assert.equal(all(f).some((n) => n.nodeName === 'INPUT'), false);
  assert.equal(all(f).some((n) => n.attributes.role === 'alert'), false);
  assert.equal(dialogs(m.box).length, 0);
  areas.down = false;
  await press(byText(f, 'button', 'Try again'));
  await m.settle();
  assert.equal(props(labelled(form(m, 'Add a rule'), 'Which area')!).value, 'login');
});

test('areas arriving while the form is open: the first is saved and what was typed stays', async (t) => {
  const areas = held(AREAS);
  const m = await loop(t, areas.answer);
  m.net.on('POST /api/projects/p1/rules', recorded);
  await press(button(m, 'Add a rule'));
  await set(labelled(form(m, 'Add a rule'), 'When')!, 'area');
  await set(labelled(form(m, 'Add a rule'), 'Give it to')!, 'p-eng');
  await set(labelled(form(m, 'Add a rule'), 'On')!, 'strong');
  assert.ok(form(m, 'Add a rule').textContent.includes('Loading the sensitive areas.'));
  assert.equal(all(form(m, 'Add a rule')).some((n) => n.nodeName === 'INPUT'), false);
  await areas.release();
  await m.settle();
  assert.equal(props(labelled(form(m, 'Add a rule'), 'Which area')!).value, 'login');
  await press(byText(form(m, 'Add a rule'), 'button', 'Add this rule'));
  await m.settle();
  assert.equal(sent(m).length, 1);
  assert.deepEqual(sent(m)[0]!.body.match, { area: 'login' });
  assert.equal(sent(m)[0]!.body.personId, 'p-eng');
  assert.equal(sent(m)[0]!.body.tier, 'strong');
  assert.equal(dialogs(m.box).length, 0);
});

test('a rule being edited keeps its area while the areas are unread', async (t) => {
  const m = await loop(t, failing(AREAS).answer);
  m.net.on('PATCH /api/rules/r1', recorded);
  await m.settle();
  await press(button(m, EDIT));
  assert.ok(form(m, 'Edit a rule').textContent.includes('payments'));
  await set(labelled(form(m, 'Edit a rule'), 'On')!, 'standard');
  await press(byText(form(m, 'Edit a rule'), 'button', 'Save this rule'));
  await m.settle();
  assert.equal(sent(m).length, 1);
  assert.equal('match' in sent(m)[0]!.body, false, 'the area is left as it is');
  assert.ok(String(sent(m)[0]!.body.labelPlain).startsWith('Work in payments'));
  assert.equal(dialogs(m.box).length, 0);
});

test('a list that was read and is empty says so and shows no text box', async (t) => {
  const m = await loop(t, (u) => (u === AREAS ? { areas: [] } : ANSWERS[u]!));
  await m.settle();
  await press(button(m, 'Add a rule'));
  await set(labelled(form(m, 'Add a rule'), 'When')!, 'area');
  const f = form(m, 'Add a rule');
  assert.ok(find(f, (n) => n.attributes.role === 'status' && n.textContent === 'There are no sensitive areas yet. Add one under "Sensitive areas" on the Checks and approvals page, then choose it here.'));
  const way = find(f, (n) => n.nodeName === 'A' && n.textContent === 'Open Checks and approvals')!;
  assert.equal(way.attributes.href, '/loop/p1/checks', 'a way to where areas are added');
  assert.ok(way.attributes.class!.split(' ').includes('min-h-target'), 'at least 44 px');
  assert.equal(all(f).some((n) => n.nodeName === 'INPUT'), false);
  assert.equal(dialogs(m.box).length, 0);
});
