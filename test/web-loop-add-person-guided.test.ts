// "Add a person" when setup is Guided: one question per step, the chips on the first one, one POST from the last button,
// and the same draft as the one page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { personFromTemplate } from '../shared/presets.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
// The switch is on the Settings page; the view can also change from another device while the Team page is open.
const { SetupViewSwitch } = await import('../web/src/components/SetupViewSwitch.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PEOPLE_URL = '/api/projects/p1/people';
const NEW = { id: 'n1', template: 'security-auditor', name: 'Security auditor', jobLine: 'x', instructions: '', may: 'read', runs: 'every_change', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1 };

async function loop(t: TestContext, setup: 'guided' | 'all' = 'guided') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(Fragment, null, createElement(SetupViewSwitch), createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/team'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on(`GET ${PEOPLE_URL}`, () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;
const button = (m: M, label: string) => byText(m.box, 'button', label);
const open = async (m: M) => { await press(button(m, 'Add a person')); await m.settle(); };
const chip = (m: M, name: string) => press(button(m, name));
/** The add form; the page's own settings have a wizard too. */
const form = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add a person')!;
const inForm = (m: M, what: (n: Node_) => boolean) => find(form(m), what);
const step = (m: M) => /Step (\d) of 5/.exec(form(m).textContent)?.[1];
const submit = (m: M) => act(async () => { props(form(m)).onSubmit({ preventDefault() {} }); });
const next = async (m: M) => { await submit(m); await m.settle(); };
const back = (m: M) => press(byText(form(m), 'button', 'Back'));
const toEnd = async (m: M) => { while (step(m) !== '5') { const was = step(m); await next(m); assert.notEqual(step(m), was, `stuck at step ${was}`); } };
const input = (m: M, value: string) => inForm(m, (n) => n.nodeName === 'INPUT' && props(n).value === value);
const textarea = (m: M, value: string) => inForm(m, (n) => n.nodeName === 'TEXTAREA' && props(n).value === value);
const control = (m: M, label: string) => {
  const l = inForm(m, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
  return inForm(m, (n) => n.attributes.id === l.attributes.for)!;
};
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path === PEOPLE_URL);
const accept = (m: M) => m.net.on(`POST ${PEOPLE_URL}`, () => new Response(JSON.stringify(NEW), { status: 201, headers: { 'x-change-id': 'cA' } }));
const setupView = (m: M, value: 'guided' | 'all') => choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value));
const JOB = 'What should this person do?';

test('(1) the first step has the chips and the job question, nothing of other steps and no "Start from"', async (t) => {
  const m = await loop(t);
  await open(m);
  assert.equal(step(m), '1');
  const seen = form(m).textContent;
  assert.match(seen, /Start from a ready-made job/);
  assert.ok(byText(form(m), 'button', 'Security auditor'));
  assert.ok(control(m, JOB));
  assert.equal(inForm(m, (n) => n.nodeName === 'LABEL' && ['Start from', 'Name', 'How many of them'].includes(n.textContent)), undefined);
  assert.doesNotMatch(seen, /What this person is allowed to do|How strong a model|Share of the spend/);
});

test('(2) Next with an empty job stays, marks the field and sends nothing', async (t) => {
  const m = await loop(t);
  await open(m);
  await next(m);
  assert.equal(step(m), '1');
  assert.match(form(m).textContent, /Fill this in\./);
  assert.equal(posts(m).length, 0);
});

test('(3) a chip, Next to the end and "Add this person" send the same POST as the one page, close and offer Undo', async (t) => {
  let body: unknown;
  await t.test('one page', async (t2) => {
    const m = await loop(t2, 'all');
    await open(m);
    await chip(m, 'Security auditor');
    accept(m);
    await press(button(m, 'Add this person'));
    await m.settle();
    body = posts(m)[0].body;
  });
  const m = await loop(t);
  await open(m);
  await chip(m, 'Security auditor');
  accept(m);
  await toEnd(m);
  assert.ok(byText(form(m), 'button', 'Add this person'));
  await next(m);
  assert.equal(posts(m).length, 1);
  assert.ok(body);
  assert.deepEqual(posts(m)[0].body, body);
  assert.equal(form(m), undefined);
  assert.ok(button(m, 'Add a person'));
  assert.ok(button(m, 'Undo'));
});

test('(4) nothing is sent before the last button, and Back keeps what was typed', async (t) => {
  const m = await loop(t);
  await open(m);
  await type(control(m, JOB), 'Reads the notes');
  await next(m);
  await type(control(m, 'Name'), 'Night watch');
  await next(m);
  await back(m);
  assert.ok(input(m, 'Night watch'));
  await back(m);
  assert.ok(textarea(m, 'Reads the notes'));
  await toEnd(m);
  assert.equal(posts(m).length, 0);
});

test('(5) a name typed by hand is kept when another chip is pressed, and so is text still being typed', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Security auditor');
  await next(m);
  await type(control(m, 'Name'), 'Night watch');
  await back(m);
  await chip(m, 'Docs writer');
  assert.ok(textarea(m, String(personFromTemplate('docs-writer').job_line)), 'chip value replaced');
  await next(m);
  assert.ok(input(m, 'Night watch'), 'typed name kept');
  await back(m);
  await type(control(m, JOB), 'My own words');
  await chip(m, 'QA tester');
  assert.ok(textarea(m, 'My own words'), 'typed job kept');
});

test('(6) a refusal keeps the last step and its values, and pressing again sends again', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Docs writer');
  const why = 'A person with this name is already in the loop.';
  m.net.on(`POST ${PEOPLE_URL}`, () => json(400, { error: why }));
  await toEnd(m);
  await next(m);
  assert.equal(step(m), '5');
  assert.ok(m.view().includes(why));
  assert.equal(button(m, 'Undo'), undefined);
  await next(m);
  assert.equal(posts(m).length, 2);
  assert.deepEqual(posts(m)[1].body, posts(m)[0].body);
  assert.equal(posts(m)[1].body.name, personFromTemplate('docs-writer').name);
});

test('(7) two quick presses of the last button send one request', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Docs writer');
  accept(m);
  await toEnd(m);
  const f = form(m);
  await act(async () => { props(f).onSubmit({ preventDefault() {} }); props(f).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.equal(posts(m).length, 1);
});

test('(8) going to All settings and back keeps the values', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Security auditor');
  await next(m);
  await type(control(m, 'Name'), 'Night watch');
  await act(async () => { props(control(m, 'Name')).onBlur({}); });
  await setupView(m, 'all');
  await m.settle();
  assert.equal(step(m), undefined);
  assert.ok(input(m, 'Night watch'));
  assert.ok(textarea(m, String(personFromTemplate('security-auditor').job_line)));
  await setupView(m, 'guided');
  await m.settle();
  assert.equal(step(m), '2');
  assert.ok(input(m, 'Night watch'));
  await back(m);
  assert.ok(textarea(m, String(personFromTemplate('security-auditor').job_line)));
});

test('(9) "Close" stands under every step, and opening again starts empty at step 1', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Docs writer');
  for (const n of ['1', '2', '3', '4', '5']) {
    assert.equal(step(m), n);
    assert.ok(button(m, 'Close'), `step ${n}`);
    if (n !== '5') await next(m);
  }
  await press(button(m, 'Close'));
  assert.equal(form(m), undefined);
  await open(m);
  assert.equal(step(m), '1');
  assert.equal(props(control(m, JOB)).value, '');
});

test('(10) every button is at least 44 px and nothing holds a raw colour, on every step', async (t) => {
  const m = await loop(t);
  await open(m);
  await chip(m, 'Docs writer');
  for (;;) {
    const all = m.box.all() as Node_[];
    for (const b of all.filter((n) => n.nodeName === 'BUTTON')) assert.match(b.attributes.class, /\bmin-h-target\b/, b.textContent);
    for (const n of all) assert.equal(/#[0-9a-f]{3,6}\b|rgb\(|\[#/i.test(n.attributes.class ?? ''), false);
    if (step(m) === '5') break;
    await next(m);
  }
});
