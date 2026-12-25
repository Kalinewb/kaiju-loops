// A person's card in "Who is in this loop": who they are and what they do in sight, Model, Runs and share under "Details".
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { loopAndTeam, button } from './helpers/web-loop.ts';
import { createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');
const { PROVIDER_REMOVED, RESTING_NOTE } = await import('../web/src/screens/loop/People.tsx');

const person = (o: Record<string, unknown>) => ({
  id: 'x', template: 'custom', name: 'X', jobLine: 'Does things.', instructions: '', may: 'read', runs: 'on_ask', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1, ...o,
});
const PEOPLE = [
  person({ id: 'a1', template: 'reviewer', name: 'Reviewer', jobLine: 'Reads every change before it merges.', runs: 'every_change', modelTier: 'strong', modelId: 'opus-test-model', spendShare: 10, sort: 1 }),
  person({ id: 'a2', name: 'Engineer', jobLine: 'Builds one task each.', runs: 'every_n_merges', runsArg: 5, count: 6, providerId: 'gone', working: false, sort: 2 }),
  person({ id: 'a3', template: 'lead', name: 'Lead', jobLine: 'Decides who works on what.', runs: 'every_minutes', runsArg: 10, sort: 3 }),
  person({ id: 'a4', template: 'product-manager', name: 'Product manager', jobLine: 'Turns ideas into tasks.', runs: 'ideas_low', sort: 4 }),
];
const PEOPLE_URL = '/api/projects/p1/people';

const all = (n: Node_) => n.all() as Node_[];
const card = (box: Node_, name: string) => find(box, (n) => n.nodeName === 'LI' && all(n).some((x) => x.nodeName === 'H3' && x.textContent.startsWith(name)))!;
const folds = (n: Node_) => all(n).filter((x) => x.nodeName === 'DETAILS');
const summaryOf = (d: Node_) => find(d, (n) => n.nodeName === 'SUMMARY')!;
const terms = (n: Node_) => all(n).filter((x) => x.nodeName === 'DT').map((x) => x.textContent);
/** True when no details element holds the node. */
const inSight = (n: Node_) => n.closest('details') === null;
const times = (text: string, what: string) => text.split(what).length - 1;

async function loop(t: TestContext, mode: 'simple' | 'advanced' = 'simple') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(Fragment, null, createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/team'] });
  const m = await mount(t, () => createElement(Later));
  const stored = { people: PEOPLE };
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on(`GET ${PEOPLE_URL}`, () => ({ people: stored.people, choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return { ...m, stored };
}

test('each card has one closed "Details" that holds Model, Runs and the share', async (t) => {
  const m = await loop(t);
  for (const name of ['Reviewer', 'Lead', 'Product manager']) {
    const [d, ...more] = folds(card(m.box, name));
    assert.equal(more.length, 0);
    assert.equal('open' in d.attributes, false);
    const s = summaryOf(d);
    assert.equal(s.textContent, 'Details');
    assert.equal(s.attributes['aria-label'], `Details: ${name}`);
    assert.ok(String(s.attributes.class).split(' ').includes('min-h-target'));
    assert.deepEqual(terms(d), ['Model', 'Runs', 'Share of the spend']);
    assert.deepEqual(terms(card(m.box, name)), terms(d), 'no row outside');
  }
  assert.ok(folds(card(m.box, 'Reviewer'))[0].textContent.includes('10%'));
});

test('who the person is and what can be done stays in sight', async (t) => {
  const m = await loop(t);
  const c = card(m.box, 'Engineer');
  const holding = (tag: string, text: string) => find(c, (n) => n.nodeName === tag && n.textContent === text)!;
  for (const n of [holding('H3', 'Engineerx6'), holding('P', 'Builds one task each.'), holding('P', 'Resting'), holding('P', RESTING_NOTE),
    find(c, (n) => n.attributes['aria-label'] === 'Working: Engineer')!, find(c, (n) => n.attributes['aria-label'] === 'Change: Engineer')!]) {
    assert.ok(n, 'on the card');
    assert.ok(inSight(n), n.textContent);
  }
});

test('a removed provider is said once, outside "Details"; everyone else has the Model row inside', async (t) => {
  const m = await loop(t);
  const c = card(m.box, 'Engineer');
  const [d] = folds(c);
  assert.equal(times(c.textContent, PROVIDER_REMOVED), 1);
  assert.equal(d.textContent.includes(PROVIDER_REMOVED), false);
  assert.deepEqual(terms(d), ['Share of the spend'], 'no Model row inside, and an engineer has no Runs');
  assert.deepEqual(terms(c), ['Share of the spend', 'Model']);
  assert.ok(inSight(find(c, (n) => n.nodeName === 'DD' && n.textContent.includes(PROVIDER_REMOVED))!));
  for (const name of ['Reviewer', 'Lead', 'Product manager']) assert.ok(terms(folds(card(m.box, name))[0]).includes('Model'), name);
});

test('an opened "Details" stays open through "Working", "Change" and a new read', async (t) => {
  const m = await loop(t);
  const opened = folds(card(m.box, 'Reviewer'))[0];
  (opened as any).setAttribute('open', '');
  const same = () => {
    assert.ok(folds(card(m.box, 'Reviewer'))[0] === opened, 'the same element');
    assert.ok('open' in opened.attributes);
    for (const name of ['Engineer', 'Lead', 'Product manager']) assert.equal('open' in folds(card(m.box, name))[0].attributes, false, name);
  };
  m.net.on('PATCH /api/people/a1', () => json(200, person({ ...PEOPLE[0], working: false })));
  const box = find(m.box, (n) => n.attributes['aria-label'] === 'Working: Reviewer')!;
  await act(async () => { props(box).onChange({ target: { checked: false }, currentTarget: { checked: false } }); });
  await m.settle();
  same();
  await press(find(m.box, (n) => n.attributes['aria-label'] === 'Change: Reviewer'));
  await m.settle();
  same();
  m.stored.people = PEOPLE.map((p) => (p.id === 'a1' ? { ...p, jobLine: 'Reads it all again.' } : p));
  await act(async () => markStale());
  await m.settle();
  assert.ok(card(m.box, 'Reviewer').textContent.includes('Reads it all again.'), 'the new read arrived');
  same();
});

test('in an added loop\'s row the name of "Details" holds the loop\'s name', async (t) => {
  const m = await loopAndTeam(t, [], 'simple');
  const why = { code: 'loop_stopped_owner', tech: 'stopped · by the owner', plain: 'Stopped by you.' };
  const care = { id: 'loop-abc-1', project_id: 'p1', name: 'Look after', job: 'maintain', wakes: 'always', wakes_arg: null, state: 'stopped',
    limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: why };
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: why }] }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [care] }));
  m.net.on('GET /api/project-loops/loop-abc-1/people', () => ({ people: [person({ id: 'm1', name: 'Maintainer' })], choices: { providers: [] } }));
  await act(async () => markStale());
  await m.settle();
  await press(button(m, 'People: Look after'));
  await m.settle();
  assert.ok(find(m.box, (n) => n.nodeName === 'SUMMARY' && n.attributes['aria-label'] === 'Details: Maintainer in "Look after"'));
});

test('the model\'s own name is inside "Details" in Advanced mode and nowhere in Simple mode', async (t) => {
  const advanced = await loop(t, 'advanced');
  assert.ok(folds(card(advanced.box, 'Reviewer'))[0].textContent.includes('opus-test-model'));
  assert.equal(times(advanced.view(), 'opus-test-model'), 1);
  const simple = await loop(t);
  assert.equal(simple.view().includes('opus-test-model'), false);
});
