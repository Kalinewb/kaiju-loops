// The two wordings of a rule made in the form: the plain one reads as the design says ("failed twice"), the technical one
// is made of the stored values. A sensitive area can only be chosen from those that exist.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { tierWord } = await import('../shared/setup-schema.ts');
const STANDARD = tierWord('standard')!.toLowerCase();

const AREAS = '/api/projects/p1/areas';
const PAYMENTS = { id: 'a1', name: 'payments', globs: ['pay/**'] };
const ODD = { id: 'r-odd', sort: 1, match: { area: 'x', failedMin: 2, kind: 'bug', size: 'big', words: ['pay', 'card'] },
  personId: 'p-eng', tier: 'strong', thenPersonId: null, labelPlain: 'Odd match → Engineer on stronger', labelTech: 'odd-technical-line' };
const answers = (areas: object[]): Record<string, object> => ({
  '/api/loops/p1/settings': { values: { preset_id: 'product', goal: 'steady', engineers_max: 2 }, choices: { presets: [{ value: 'product', label: 'Product team' }] } },
  '/api/projects': { projects: [{ id: 'p1', setup_state: 'ready', values: { stage: 'development' } }], choices: { machines: [] } },
  '/api/projects/p1/approvals': { approvals: ['high_risk'] },
  '/api/projects/p1/checks': { static: [], full: [], timeout_s: 600 },
  '/api/projects/p1/rules': { rules: [ODD] },
  '/api/projects/p1/people': { people: [{ id: 'p-eng', name: 'Engineer' }, { id: 'p-rev', name: 'Reviewer' }], choices: { providers: [] } },
  [AREAS]: { areas },
});

async function loop(t: TestContext, areas: object[] = [PAYMENTS], mode: 'simple' | 'advanced' = 'simple') {
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(Fragment, null, createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/team'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  const known = answers(areas);
  for (const url of Object.keys(known)) m.net.on(`GET ${url}`, () => known[url]!);
  m.net.on('POST /api/projects/p1/rules', () => ({ changeId: null, note: { code: 'x', tech: 'x', plain: 'Saved.' } }));
  m.net.on('PATCH /api/rules/r-odd', () => ({ changeId: null, note: { code: 'x', tech: 'x', plain: 'Saved.' } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;
const all = (box: Node_) => box.all() as Node_[];
const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label))!;
const form = (m: M, name = 'Add a rule') => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const labelled = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label);
  return l && find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const set = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const sent = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');

/** Opens "Add a rule", fills in what is given and saves; returns the body sent. */
async function add(m: M, fields: Record<string, string>, then?: string) {
  await press(button(m, 'Add a rule'));
  for (const [label, value] of Object.entries(fields)) await set(labelled(form(m), label)!, value);
  if (then) {
    await press(byText(form(m), 'button', 'More choices'));
    await set(labelled(form(m), 'Then')!, then);
  }
  await press(byText(form(m), 'button', 'Add this rule'));
  await m.settle();
  return sent(m).at(-1)!.body;
}

const KINDS: [string, Record<string, string>, string, string][] = [
  ['everything else', { When: 'all' }, 'Everything else', 'everything'],
  ['an area', { When: 'area' }, 'Work in payments', 'area:payments'],
  ['a failed count', { When: 'failed' }, 'A task that failed twice', 'failed>=2'],
  ['words', { When: 'words', Words: 'pay, card' }, 'Words in the title: pay, card', 'words:pay, card'],
];
for (const [name, fields, plain, tech] of KINDS) {
  test(`${name}: a plain sentence and a different technical line are sent`, async (t) => {
    const m = await loop(t);
    const body = await add(m, { ...fields, 'Give it to': 'p-eng' });
    assert.equal(body.labelPlain, `${plain} → Engineer on ${STANDARD}`);
    assert.equal(body.labelTech, `${tech} → Engineer (standard)`);
    assert.notEqual(body.labelPlain, body.labelTech);
  });
}

for (const [count, plain] of [['1', 'A task that failed once'], ['2', 'A task that failed twice'], ['3', 'A task that failed 3 or more times']] as const) {
  test(`a count of ${count} reads "${plain}"`, async (t) => {
    const m = await loop(t);
    const body = await add(m, { When: 'failed', 'How many times': count, 'Give it to': 'p-eng' });
    assert.ok(String(body.labelPlain).startsWith(`${plain} → Engineer`), String(body.labelPlain));
    assert.deepEqual(body.match, { failedMin: Number(count) });
  });
}

test('"Their usual" names no strength, and a second person ends the technical line', async (t) => {
  const m = await loop(t);
  const body = await add(m, { 'Give it to': 'p-eng', On: '' }, 'p-rev');
  assert.equal(body.labelTech, 'everything → Engineer, then Reviewer');
});

test('a match the form cannot express keeps its plain wording and gets a technical one from its keys', async (t) => {
  const m = await loop(t);
  await press(button(m, `Edit: ${ODD.labelPlain}`));
  await set(labelled(form(m, 'Edit a rule'), 'Give it to')!, 'p-rev');
  await press(byText(form(m, 'Edit a rule'), 'button', 'Save this rule'));
  await m.settle();
  const body = sent(m)[0]!.body;
  assert.ok(String(body.labelPlain).startsWith('Odd match → Reviewer'), String(body.labelPlain));
  assert.equal(body.labelTech, 'area:x, failed>=2, kind:bug, size:big, words:pay, card → Reviewer (strong)');
  assert.equal('match' in body, false);
});

test('with no areas nothing is sent; one that is added is chosen and saved, keeping what was chosen before', async (t) => {
  const m = await loop(t, []);
  await press(button(m, 'Add a rule'));
  await set(labelled(form(m), 'When')!, 'area');
  await set(labelled(form(m), 'Give it to')!, 'p-rev');
  await set(labelled(form(m), 'On')!, 'strong');
  await press(byText(form(m), 'button', 'Add this rule'));
  await m.settle();
  assert.equal(sent(m).length, 0);
  assert.ok(form(m).textContent.includes('Choose which sensitive area.'));
  m.net.on(`GET ${AREAS}`, () => ({ areas: [PAYMENTS] }));
  await act(async () => { refreshAll(); });
  await m.settle();
  assert.equal(props(labelled(form(m), 'Which area')!).value, 'payments');
  assert.equal(props(labelled(form(m), 'Give it to')!).value, 'p-rev');
  assert.equal(props(labelled(form(m), 'On')!).value, 'strong');
  assert.equal(all(form(m)).some((n) => n.attributes.role === 'alert'), false, 'the refusal is gone');
  await press(byText(form(m), 'button', 'Add this rule'));
  await m.settle();
  assert.equal(sent(m).length, 1);
  assert.deepEqual(sent(m)[0]!.body.match, { area: 'payments' });
  assert.equal(sent(m)[0]!.body.personId, 'p-rev');
  assert.equal(sent(m)[0]!.body.tier, 'strong');
  assert.equal(dialogs(m.box).length, 0);
});

test('the technical line is on the page in Advanced mode only', async (t) => {
  const simple = await loop(t);
  assert.ok(simple.view().includes(ODD.labelPlain));
  assert.equal(simple.view().includes(ODD.labelTech), false);
  const advanced = await loop(t, [PAYMENTS], 'advanced');
  assert.ok(advanced.view().includes(ODD.labelTech));
});
