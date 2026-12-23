// "Who is in this loop" on the Loop page: the cards, Working with Undo, Change, and a failed read that hides nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, filled, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const person = (o: Record<string, unknown>) => ({
  id: 'x', template: 'custom', name: 'X', jobLine: 'Does things.', instructions: '', may: 'read', runs: 'on_ask', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1, ...o,
});
const PEOPLE = [
  person({ id: 'a1', template: 'reviewer', name: 'Reviewer', jobLine: 'Reads every change before it merges.', runs: 'every_change', modelTier: 'strong', modelId: 'opus-test-model', spendShare: 10, sort: 1 }),
  person({ id: 'a2', name: 'Engineer', jobLine: 'Builds one task each.', runs: 'every_n_merges', runsArg: 5, count: 6, sort: 2 }),
  person({ id: 'a3', template: 'lead', name: 'Lead', jobLine: 'Decides who works on what.', runs: 'every_minutes', runsArg: 10, modelTier: 'small', spendShare: 2, count: 1, sort: 3 }),
];
const RULES = [{ id: 'r1', sort: 1, labelPlain: 'Database changes → Engineer on Opus', labelTech: 'area:db → opus' }];
const PEOPLE_URL = '/api/projects/p1/people';

async function loop(t: TestContext, o: { people?: unknown[]; mode?: 'simple' | 'advanced'; peopleFails?: boolean } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  const stored = (o.people ?? PEOPLE).map((p) => ({ ...(p as object) }));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: RULES }));
  m.net.on(`GET ${PEOPLE_URL}`, () => (o.peopleFails ? json(500, { error: 'The people could not be read.' }) : { people: stored, choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  const named = (label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  const working = (name: string) => find(m.box, (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === `Working: ${name}`)!;
  return { ...m, named, working };
}
const patches = (m: { net: { sent: { method: string; path: string; body: unknown }[] } }) => m.net.sent.filter((s) => s.method === 'PATCH');
const toggle = (n: Node_, checked: boolean) => act(async () => { props(n).onChange({ target: { checked }, currentTarget: { checked } }); });

test('the cards come in the server order with name, job line and the schema labels', async (t) => {
  const m = await loop(t);
  const v = m.view();
  const at = PEOPLE.map((p) => v.indexOf(p.jobLine));
  assert.ok(at.every((x) => x >= 0) && at[0] < at[1] && at[1] < at[2], 'in order');
  assert.ok(v.includes('Reads every change before it merges.'));
  for (const word of ['Stronger', 'Lighter', 'Standard', 'On every change', 'Every few minutes', '10%', '2%', '5%', 'Who is in this loop']) assert.ok(v.includes(word), word);
  assert.ok(v.includes('Who gets what'));
  // When the engineer works is their loop's to say: only the reviewer's and the lead's cards say when they run.
  assert.equal(v.includes('After every 5 merges'), false);
  assert.equal(v.split('Runs').length, 3);
});

test('a count above 1 shows x6, a count of 1 shows none', async (t) => {
  const m = await loop(t);
  const v = m.view();
  assert.ok(v.includes('x6'));
  assert.equal(/x1\b/.test(v), false);
  assert.equal(v.split(/x\d/).length, 2, 'only one count is shown');
});

test('Working off sends {working:false}, the card says Resting and Undo posts the change', async (t) => {
  const m = await loop(t);
  m.net.on('PATCH /api/people/a1', () => new Response(JSON.stringify(person({ id: 'a1', working: false })), { status: 200, headers: { 'x-change-id': 'cP' } }));
  m.net.on('POST /api/undo/cP', () => ({ ok: true, changeId: 'c2' }));
  assert.equal(m.view().includes('Resting'), false);
  await toggle(m.working('Reviewer'), false);
  await m.settle();
  assert.deepEqual(patches(m).map((s) => [s.path, s.body]), [['/api/people/a1', { working: false }]]);
  assert.ok(m.view().includes('Resting'));
  assert.ok(m.view().includes('Nothing is lost'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/cP'));
});

test('a refused change shows its plain sentence and leaves the box as stored', async (t) => {
  const m = await loop(t);
  const why = 'This person is not there any more. Nothing was changed.';
  m.net.on('PATCH /api/people/a1', () => json(400, { error: why }));
  await toggle(m.working('Reviewer'), false);
  await m.settle();
  assert.ok(m.view().includes(why));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.equal(m.view().includes('Resting'), false);
  assert.equal(props(m.working('Reviewer')).checked, true);
});

test('sending nothing new offers no Undo', async (t) => {
  const m = await loop(t);
  m.net.on('PATCH /api/people/a1', () => json(200, person({ id: 'a1' })));
  await toggle(m.working('Reviewer'), false);
  await m.settle();
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('Change opens the form and changing the name sends only {name}', async (t) => {
  const m = await loop(t);
  m.net.on('PATCH /api/people/a3', () => new Response(JSON.stringify(person({ id: 'a3', name: 'Chief' })), { status: 200, headers: { 'x-change-id': 'cN' } }));
  await press(m.named('Change: Lead'));
  const input = find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === 'Lead')!;
  assert.ok(input, 'the form shows the name');
  await act(async () => { props(input).onChange({ target: { value: 'Chief' }, currentTarget: { value: 'Chief' } }); });
  await act(async () => { props(input).onBlur?.({ target: { value: 'Chief' }, currentTarget: { value: 'Chief' } }); });
  await m.settle();
  assert.deepEqual(patches(m).map((s) => s.body), [{ name: 'Chief' }]);
  assert.ok(byText(m.box, 'button', 'Undo'));
});

test('a loop with nobody shows the empty line', async (t) => {
  const m = await loop(t, { people: [] });
  assert.ok(m.view().includes('Nobody is in this loop yet.'));
});

test('a failing people read leaves the rules visible', async (t) => {
  const m = await loop(t, { peopleFails: true });
  assert.ok(m.view().includes(RULES[0].labelPlain));
  assert.ok(m.view().includes('The people could not be read.'));
  assert.equal(m.view().includes('Nobody is in this loop yet.'), false);
});

test('Advanced mode shows the model name and Simple does not', async (t) => {
  const advanced = await loop(t, { mode: 'advanced' });
  assert.ok(advanced.view().includes('opus-test-model'));
  const simple = await loop(t, { mode: 'simple' });
  assert.equal(simple.view().includes('opus-test-model'), false);
});
