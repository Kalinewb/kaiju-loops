// "Add a person": each opening of the form is its own, the wait says that a person is being added, and typed text that was
// refused is kept through a change of view and a ready-made job, in both views.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
// The switch is on the Settings page; the view can also change from another device while the Team page is open.
const { SetupViewSwitch } = await import('../web/src/components/SetupViewSwitch.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PEOPLE_URL = '/api/projects/p1/people';
const NEW = { id: 'n1', template: 'docs-writer', name: 'Docs writer', jobLine: 'x', instructions: '', may: 'read', runs: 'every_change', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1 };
const ADDING = 'Adding this person…';
const LONG = 'n'.repeat(61);
type View = 'guided' | 'all';
const VIEWS: View[] = ['guided', 'all'];
const other = (v: View): View => (v === 'guided' ? 'all' : 'guided');

async function loop(t: TestContext, setup: View) {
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
/** A turn for the screen to draw. Not `m.settle`: that waits for every answer, and these tests hold some back. */
const tick = () => act(async () => { await new Promise<void>((done) => setTimeout(done, 50)); });
const button = (m: M, label: string) => byText(m.box, 'button', label);
const form = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add a person')!;
const inForm = (m: M, what: (n: Node_) => boolean) => find(form(m), what);
const open = async (m: M) => { await press(button(m, 'Add a person')); await tick(); };
// Guided draws "Close" under the steps, outside their form.
const close = (m: M) => press(button(m, 'Close'));
const step = (m: M) => /Step (\d) of 5/.exec(form(m).textContent)?.[1];
const submit = (m: M) => act(async () => { props(form(m)).onSubmit({ preventDefault() {} }); });
const next = async (m: M) => { await submit(m); await tick(); };
const toEnd = async (m: M) => { while (step(m) !== '5') { const was = step(m); await next(m); assert.notEqual(step(m), was, `stuck at step ${was}`); } };
const control = (m: M, label: string) => {
  const l = inForm(m, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
  return inForm(m, (n) => n.attributes.id === l.attributes.for)!;
};
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const posts = (m: M) => m.net.sent.filter((s) => s.method === 'POST' && s.path === PEOPLE_URL);
const setupView = async (m: M, value: View) => {
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value));
  await tick();
};
const chip = async (m: M, name: string) => { await press(byText(form(m), 'button', name)); await tick(); };
/** The last button: it is there on the one page, and on the last step when guided. */
const last = (m: M) => byText(form(m), 'button', 'Add this person')!;
/** Gets the last button on screen and presses it. */
async function add(m: M, view: View) {
  if (view === 'guided') { await toEnd(m); await submit(m); } else await press(last(m));
  await tick();
}
const status = (m: M) => inForm(m, (n) => n.attributes.role === 'status')!.textContent;
/** Holds every answer to an add until the test gives it. */
function held(m: M) {
  const answers: ((r: Response) => void)[] = [];
  m.net.on(`POST ${PEOPLE_URL}`, () => new Promise<Response>((resolve) => { answers.push(resolve); }));
  const answer = async (i: number, r: Response) => { await act(async () => { answers[i](r); }); await tick(); };
  const yes = (i: number, name: string) => answer(i, new Response(JSON.stringify({ ...NEW, name }), { status: 201, headers: { 'x-change-id': `c${i}` } }));
  return { yes, no: (i: number) => answer(i, json(400, { error: 'Not this one.' })) };
}
/** Opens the name field: it is on the second step when guided. */
async function toName(m: M, view: View) {
  if (view === 'guided' && step(m) === '1') await next(m);
  return control(m, 'Name');
}

for (const view of VIEWS) {
  test(`(1)(2) ${view}: a form opened during a wait sends its own person, and the first answer leaves it alone`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await open(m);
    await chip(m, 'Docs writer');
    await add(m, view);
    await close(m);
    await open(m);
    assert.equal(status(m), '', 'the new form waits for nothing');
    await chip(m, 'Security auditor');
    await add(m, view);
    assert.equal(posts(m).length, 2);
    assert.equal(posts(m)[0].body.name, 'Docs writer');
    assert.equal(posts(m)[1].body.name, 'Security auditor');
    await server.yes(0, 'Docs writer');
    assert.ok(form(m), 'the second form is still open');
    assert.equal(status(m), ADDING);
    if (view === 'guided') assert.equal(step(m), '5');
    else assert.equal(props(control(m, 'Name')).value, 'Security auditor');
    assert.ok(m.view().includes('Added Docs writer.'));
    assert.ok(button(m, 'Undo'));
    await server.yes(1, 'Security auditor');
    assert.equal(form(m), undefined);
  });

  test(`(1) ${view}: a first answer that comes before the second send keeps the new form's values`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await open(m);
    await chip(m, 'Docs writer');
    await add(m, view);
    await close(m);
    await open(m);
    const job = 'What should this person do?';
    await type(control(m, job), 'Watches the builds');
    await type(await toName(m, view), 'Night watch');
    await server.yes(0, 'Docs writer');
    assert.ok(form(m));
    assert.equal(props(control(m, 'Name')).value, 'Night watch');
    assert.ok(m.view().includes('Added Docs writer.'));
  });

  test(`(3)(4) ${view}: one request for one opening, and both views say what is waited for`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await open(m);
    await chip(m, 'Docs writer');
    if (view === 'guided') await toEnd(m);
    const f = form(m);
    await act(async () => { props(f).onSubmit({ preventDefault() {} }); props(f).onSubmit({ preventDefault() {} }); });
    await tick();
    assert.equal(posts(m).length, 1);
    for (const v of [view, other(view), view]) {
      await setupView(m, v);
      assert.equal(status(m), ADDING, v);
      assert.doesNotMatch(m.view(), /Saving…/);
      if (v === 'guided') await toEnd(m);
      assert.equal(props(last(m)).disabled, true, v);
      await submit(m);
      await tick();
      assert.equal(posts(m).length, 1, v);
    }
    await server.no(0);
    assert.equal(status(m), '');
    assert.doesNotMatch(m.view(), /Adding this person|Saving…/);
    assert.equal(props(last(m)).disabled, false);
    await submit(m);
    await tick();
    assert.equal(posts(m).length, 2);
    await server.yes(1, 'Docs writer');
    assert.equal(form(m), undefined);
  });

  test(`(5) ${view}: a refused name stays marked through both views and a ready-made job, and is never sent`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    const marked = async (v: View) => {
      const name = await toName(m, v);
      assert.equal(props(name).value, LONG, v);
      assert.equal(props(name)['aria-invalid'], true, v);
      assert.match(form(m).textContent, /60/, v);
    };
    await open(m);
    await chip(m, 'Docs writer');
    await type(await toName(m, view), LONG);
    // The view is changed while the text is only typed: nothing has applied it yet.
    await setupView(m, other(view));
    await marked(other(view));
    await setupView(m, view);
    await marked(view);
    if (view === 'guided') await press(byText(form(m), 'button', 'Back'));
    await chip(m, 'Security auditor');
    await marked(view);
    // Neither the last button nor Next gets past it.
    await submit(m);
    await tick();
    assert.equal(posts(m).length, 0);
    await marked(view);
    await type(control(m, 'Name'), 'Night watch');
    await add(m, view);
    assert.equal(posts(m).length, 1);
    assert.equal(posts(m)[0].body.name, 'Night watch');
    await server.yes(0, 'Night watch');
  });

  test(`(6) ${view}: closing drops the typed text, and opening again starts empty`, async (t) => {
    const m = await loop(t, view);
    await open(m);
    await chip(m, 'Docs writer');
    await type(await toName(m, view), LONG);
    await close(m);
    await open(m);
    if (view === 'guided') {
      assert.equal(props(control(m, 'What should this person do?')).value, '');
      await type(control(m, 'What should this person do?'), 'Watches');
    }
    const name = await toName(m, view);
    assert.equal(props(name).value, '');
    assert.equal(props(name)['aria-invalid'], undefined);
  });
}
