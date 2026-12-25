// The rule form's "When" refusals on the Loop page: no sensitive area, a bad count, no words, a person who left, a match
// the form cannot express. A refusal shows its sentence beside the form, sends nothing and keeps what was typed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const NO_AREA = 'Choose which sensitive area.';
const NO_COUNT = 'Write how many times, as a whole number from 1.';
const NO_WORDS = 'Write at least one word, separated by commas.';
const GONE = 'Someone no longer here';
const COUNT_LABEL = 'A task that failed 3 or more times → ';
const WORDS_LABEL = 'Words in the title: a, b → ';

const PEOPLE = [{ id: 'p-eng', name: 'Engineer' }, { id: 'p-rev', name: 'Reviewer' }];
const URL = '/api/projects/p1/rules';
const rule = (id: string, match: Record<string, unknown>, personId: string, labelPlain: string) =>
  ({ id, sort: 1, match, personId, person: 'Engineer', tier: 'strong', thenPersonId: null, thenPerson: null, labelPlain, labelTech: labelPlain });
const LEFT = rule('r-left', { area: 'database' }, 'p-gone', 'Database changes → Engineer on stronger');
const ODD = rule('r-odd', { area: 'x', failedMin: 2 }, 'p-eng', 'Odd match → Engineer on stronger');
const recorded = { changeId: 'cX', note: { code: 'x', tech: 'x', plain: 'Rule saved.' } };

async function loop(t: TestContext, rules: unknown[] = []) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(Fragment, null, createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/team'] });
  const m = await mount(t, () => createElement(Later));
  // No sensitive area is defined, so "A sensitive area" starts with nothing chosen.
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on(`GET ${URL}`, () => ({ rules }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: PEOPLE, choices: { providers: [] } }));
  m.net.on(`POST ${URL}`, () => recorded);
  m.net.on('PATCH /api/rules/r-left', () => recorded);
  m.net.on('PATCH /api/rules/r-odd', () => recorded);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;
const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label))!;
const form = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const labelled = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const set = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const posts = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');
const ADD = 'Add a rule';

async function add(m: M, when: string) {
  await press(button(m, ADD));
  await set(labelled(form(m, ADD), 'When'), when);
}
async function submit(m: M) {
  await set(labelled(form(m, ADD), 'Give it to'), 'p-eng');
  await press(byText(form(m, ADD), 'button', 'Add this rule'));
  await m.settle();
}

test('a sensitive area with none chosen is refused beside the form, nothing is sent and the typed values stay', async (t) => {
  const m = await loop(t);
  await add(m, 'area');
  await set(labelled(form(m, ADD), 'On'), 'strong');
  await submit(m);
  assert.ok(find(form(m, ADD), (n) => n.attributes.role === 'alert' && n.textContent.includes(NO_AREA)), 'beside the form');
  assert.equal(posts(m).length, 0);
  assert.equal(props(labelled(form(m, ADD), 'When')).value, 'area');
  assert.equal(props(labelled(form(m, ADD), 'Give it to')).value, 'p-eng');
  assert.equal(props(labelled(form(m, ADD), 'On')).value, 'strong');
});

for (const bad of ['0', '1.5', '', 'x']) {
  test(`a failed-count of '${bad}' is refused and nothing is sent`, async (t) => {
    const m = await loop(t);
    await add(m, 'failed');
    await set(labelled(form(m, ADD), 'How many times'), bad);
    await submit(m);
    assert.ok(find(form(m, ADD), (n) => n.attributes.role === 'alert' && n.textContent.includes(NO_COUNT)));
    assert.equal(posts(m).length, 0);
    assert.equal(props(labelled(form(m, ADD), 'How many times')).value, bad, 'what was typed stays');
  });
}

test("a failed-count of '3' saves as failedMin 3 with its label", async (t) => {
  const m = await loop(t);
  await add(m, 'failed');
  await set(labelled(form(m, ADD), 'How many times'), '3');
  await submit(m);
  assert.equal(posts(m).length, 1);
  const sent = posts(m)[0];
  assert.deepEqual(sent.body.match, { failedMin: 3 });
  assert.ok(String(sent.body.labelPlain).startsWith(COUNT_LABEL + 'Engineer'), String(sent.body.labelPlain));
  assert.ok(String(sent.body.labelTech).startsWith('failed>=3 → Engineer'), String(sent.body.labelTech));
});

for (const bad of ['', ' , ,, ']) {
  test(`words that are '${bad}' are refused and nothing is sent`, async (t) => {
    const m = await loop(t);
    await add(m, 'words');
    await set(labelled(form(m, ADD), 'Words'), bad);
    await submit(m);
    assert.ok(find(form(m, ADD), (n) => n.attributes.role === 'alert' && n.textContent.includes(NO_WORDS)));
    assert.equal(posts(m).length, 0);
    assert.equal(props(labelled(form(m, ADD), 'Words')).value, bad);
  });
}

test("words 'a, b ,' save as ['a', 'b'] with their label", async (t) => {
  const m = await loop(t);
  await add(m, 'words');
  await set(labelled(form(m, ADD), 'Words'), 'a, b ,');
  await submit(m);
  assert.equal(posts(m).length, 1);
  const sent = posts(m)[0];
  assert.deepEqual(sent.body.match, { words: ['a', 'b'] });
  assert.ok(String(sent.body.labelPlain).startsWith(WORDS_LABEL + 'Engineer'), String(sent.body.labelPlain));
});

test('a rule whose person left opens with them shown, and changing only its tier sends only the tier', async (t) => {
  const m = await loop(t, [LEFT]);
  await press(button(m, `Edit: ${LEFT.labelPlain}`));
  const f = form(m, 'Edit a rule');
  const who = labelled(f, 'Give it to');
  assert.equal(props(who).value, 'p-gone');
  const chosen = find(who, (n) => n.nodeName === 'OPTION' && n.attributes.value === 'p-gone')!;
  assert.equal(chosen.textContent.trim(), GONE);
  await set(labelled(f, 'On'), 'standard');
  await press(byText(form(m, 'Edit a rule'), 'button', 'Save this rule'));
  await m.settle();
  assert.equal(posts(m).length, 1);
  const body = posts(m)[0].body;
  assert.equal(body.tier, 'standard');
  assert.deepEqual(Object.keys(body).sort(), ['labelPlain', 'labelTech', 'tier']);
});

test('a rule whose match the form cannot express opens kept as it is, and a changed person sends no match', async (t) => {
  const m = await loop(t, [ODD]);
  await press(button(m, `Edit: ${ODD.labelPlain}`));
  const f = form(m, 'Edit a rule');
  assert.equal(props(labelled(f, 'When')).value, 'kept');
  await set(labelled(f, 'Give it to'), 'p-rev');
  await press(byText(form(m, 'Edit a rule'), 'button', 'Save this rule'));
  await m.settle();
  assert.equal(posts(m).length, 1);
  const body = posts(m)[0].body;
  assert.equal(body.personId, 'p-rev');
  assert.equal('match' in body, false, 'the match is not sent');
  assert.deepEqual(Object.keys(body).sort(), ['labelPlain', 'labelTech', 'personId']);
  assert.ok(String(body.labelPlain).startsWith('Odd match → Reviewer'), String(body.labelPlain));
});
