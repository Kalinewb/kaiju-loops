// "Add a person" on the Loop page: ready-made jobs fill the form, the checks run before anything is sent, one POST with
// Undo, and a refused add keeps the form.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { personFromTemplate } from '../shared/presets.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PEOPLE_URL = '/api/projects/p1/people';
const NEW = { id: 'n1', template: 'security-auditor', name: 'Security auditor', jobLine: 'x', instructions: '', may: 'read', runs: 'every_change', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1 };

async function loop(t: TestContext) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on(`GET ${PEOPLE_URL}`, () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;
const button = (m: M, label: string) => byText(m.box, 'button', label);
const open = async (m: M) => { await press(button(m, 'Add a person')); await m.settle(); };
const chip = (m: M, name: string) => press(button(m, name));
const inputWith = (m: M, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
const textareaWith = (m: M, value: string) => find(m.box, (n) => n.nodeName === 'TEXTAREA' && props(n).value === value)!;
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path === PEOPLE_URL);
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });

test('the form is closed until the dashed card is pressed', async (t) => {
  const m = await loop(t);
  assert.equal(button(m, 'Add this person'), undefined);
  await open(m);
  assert.ok(button(m, 'Add this person'));
  assert.ok(button(m, 'Security auditor'));
});

test('a template chip fills name, job line and may from personFromTemplate, and asks nothing about when they run', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Security auditor');
  const want = personFromTemplate('security-auditor');
  assert.ok(inputWith(m, String(want.name)), 'name');
  assert.ok(textareaWith(m, String(want.job_line)), 'job line');
  const checked = (v: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === v && props(n).checked === true);
  assert.ok(checked(String(want.may)), 'may');
  assert.doesNotMatch(m.view(), /On every change|When this person starts work/);
});

test('a template that runs after some merges asks for no number', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'QA tester');
  assert.equal(personFromTemplate('qa-tester').runs, 'every_n_merges');
  assert.doesNotMatch(m.view(), /between runs|After every/);
});

test('an empty name is refused beside the field and nothing is sent', async (t) => {
  const m = await loop(t);
  await open(m);
  await press(button(m, 'Add this person'));
  await m.settle();
  assert.ok(m.view().includes('Fill this in.'));
  assert.equal(posts(m).length, 0);
  assert.ok(button(m, 'Add this person'));
});

test('Add this person sends one POST with the draft, offers Undo, and closes the form', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Security auditor');
  m.net.on(`POST ${PEOPLE_URL}`, () => new Response(JSON.stringify(NEW), { status: 201, headers: { 'x-change-id': 'cA' } }));
  m.net.on('POST /api/undo/cA', () => ({ ok: true, changeId: 'c2' }));
  await press(button(m, 'Add this person'));
  await m.settle();
  const sent = posts(m);
  assert.equal(sent.length, 1);
  const { runs: _runs, ...want } = personFromTemplate('security-auditor');
  for (const [k, v] of Object.entries(want)) assert.deepEqual(sent[0].body[k], v, k);
  assert.deepEqual(['runs', 'runs_arg'].filter((k) => Object.hasOwn(sent[0].body, k)), [], 'when they run is not sent');
  assert.equal(button(m, 'Add this person'), undefined, 'the form closed');
  assert.ok(button(m, 'Add a person'));
  await press(button(m, 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/cA'));
});

test('a refused add keeps the form and its values and shows the sentence', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Docs writer');
  const why = 'A person with this name is already in the loop.';
  m.net.on(`POST ${PEOPLE_URL}`, () => json(400, { error: why }));
  await press(button(m, 'Add this person'));
  await m.settle();
  assert.ok(m.view().includes(why));
  assert.ok(button(m, 'Add this person'));
  assert.ok(inputWith(m, String(personFromTemplate('docs-writer').name)));
  assert.equal(button(m, 'Undo'), undefined);
});

test('pressing a chip again keeps what the person typed, unless it was a template value', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Security auditor');
  await type(inputWith(m, 'Security auditor'), 'Night watch');
  await act(async () => { props(inputWith(m, 'Night watch')).onBlur?.({ target: { value: 'Night watch' }, currentTarget: { value: 'Night watch' } }); });
  await chip(m, 'Docs writer');
  assert.ok(inputWith(m, 'Night watch'), 'typed name kept');
  assert.ok(textareaWith(m, String(personFromTemplate('docs-writer').job_line)), 'template value replaced');
});

test('every control is at least 44 px and nothing holds a raw colour', async (t) => {
  const m = await loop(t);
  await open(m);
  const all = m.box.all() as Node_[];
  const buttons = all.filter((n) => n.nodeName === 'BUTTON');
  assert.ok(buttons.length > 10);
  for (const b of buttons) assert.match(b.attributes.class, /\bmin-h-target\b/, b.textContent);
  for (const n of all) assert.equal(/#[0-9a-f]{3,6}\b|rgb\(|\[#/i.test(n.attributes.class ?? ''), false);
});
