// The rule form says when the chosen sensitive area is gone, and the rule's row carries the note.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { words } = await import('../shared/words.ts');

const RULE = { id: 'r1', sort: 1, match: { area: 'Billing' } as { area: string }, personId: 'p-eng', tier: 'strong', thenPersonId: null,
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
const HINT = 'There is no such area now, so this rule matches nothing. Choose another one.';

type Answer = (url: string) => object | Response | Promise<object | Response>;

async function loop(t: TestContext, answer: Answer = (url) => ANSWERS[url]!, mode: 'simple' | 'advanced' = 'simple') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  for (const url of Object.keys(ANSWERS)) m.net.on(`GET ${url}`, () => answer(url) as object);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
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
const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label))!;
const form = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const labelled = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label);
  return l && find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const set = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const sent = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');
const recorded = () => ({ changeId: null, note: { code: 'x', tech: 'x', plain: 'Saved.' } });
const submit = async (m: M, f: Node_, label: string) => { await press(byText(f, 'button', label)); await m.settle(); };
const rules = (area: string, extra: object = {}) => ({ rules: [{ ...RULE, match: { area }, ...extra }, { ...RULE, id: 'r2', sort: 2, match: {}, labelPlain: 'Everything else → Engineer' }] });
const answering = (area: string, extra: object = {}): Answer => (u) => (u === '/api/projects/p1/rules' ? rules(area, extra) : ANSWERS[u]!);
const areaSelect = (m: M) => labelled(form(m, 'Edit a rule'), 'Which area')!;
const options = (n: Node_) => (n.all() as Node_[]).filter((o) => o.nodeName === 'OPTION').map((o) => o.textContent);
const edit = async (m: M) => { await m.settle(); await press(button(m, EDIT)); };

test('a missing area has the hint, which goes when another one is chosen', async (t) => {
  const m = await loop(t, answering('Billing'));
  await edit(m);
  assert.deepEqual(options(areaSelect(m)), ['Billing', 'login', 'payments']);
  assert.ok(form(m, 'Edit a rule').textContent.includes(HINT));
  await set(areaSelect(m), 'login');
  assert.equal(form(m, 'Edit a rule').textContent.includes(HINT), false);
  assert.equal(dialogs(m.box).length, 0);
});

for (const [name, answer] of [
  ['load', (u: string) => (u === AREAS ? new Promise<object>(() => {}) : rules('Billing'))],
  ['cannot be read', (u: string) => (u === AREAS ? json(500, { error: 'Away.' }) : rules('Billing'))],
] as const) {
  test(`nothing is claimed while the areas ${name}`, async (t) => {
    const m = await loop(t, (u) => (u === AREAS || u === '/api/projects/p1/rules' ? answer(u) : ANSWERS[u]!));
    if (name === 'load') await press(button(m, EDIT)); else await edit(m);
    assert.ok(form(m, 'Edit a rule').textContent.includes('Billing'));
    assert.equal(m.view().includes(HINT), false);
  });
}

for (const stored of ['Payments', ' PAYMENTS ']) {
  test(`"${stored}" is the listed area: offered once, no hint, and not sent when another thing changes`, async (t) => {
    const m = await loop(t, answering(stored));
    m.net.on('PATCH /api/rules/r1', recorded);
    await edit(m);
    assert.deepEqual(options(areaSelect(m)), ['login', 'payments']);
    assert.equal(props(areaSelect(m)).value, 'payments');
    assert.equal(m.view().includes(HINT), false);
    await set(labelled(form(m, 'Edit a rule'), 'On')!, 'standard');
    await submit(m, form(m, 'Edit a rule'), 'Save this rule');
    assert.equal('match' in sent(m)[0]!.body, false);
  });
}

test('saving another change of a rule for a missing area sends no match', async (t) => {
  const m = await loop(t, answering('Billing'));
  m.net.on('PATCH /api/rules/r1', recorded);
  await edit(m);
  await set(labelled(form(m, 'Edit a rule'), 'On')!, 'standard');
  await submit(m, form(m, 'Edit a rule'), 'Save this rule');
  assert.equal(sent(m)[0]!.body.tier, 'standard');
  assert.equal('match' in sent(m)[0]!.body, false);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`in ${mode} mode the note is in the rule's own row`, async (t) => {
    const note = words('rule_area_gone', { area: 'Billing' });
    const m = await loop(t, answering('Billing', { note }), mode);
    await m.settle();
    const [shown, hidden] = mode === 'simple' ? [note.plain, note.tech] : [note.tech, note.plain];
    const row = (label: string) => find(m.box, (n) => n.nodeName === 'LI' && n.textContent.includes(label))!.textContent;
    assert.ok(row(RULE.labelPlain).includes(shown));
    assert.equal(row(RULE.labelPlain).includes(hidden), false);
    assert.equal(row('Everything else').includes(shown), false);
  });
}
