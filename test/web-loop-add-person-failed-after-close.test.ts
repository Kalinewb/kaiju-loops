// "Add a person": an add that fails after the form was closed offers to open that form again, with everything in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PEOPLE_URL = '/api/projects/p1/people';
const NEW = { id: 'n1', template: 'docs-writer', name: 'Docs writer', jobLine: 'x', instructions: '', may: 'read', runs: 'every_change', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1 };
const ADDING = 'Adding this person…';
const LONG = 'n'.repeat(61);
type View = 'guided' | 'all';
const VIEWS: View[] = ['guided', 'all'];

async function loop(t: TestContext, setup: View) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }, { path: '/elsewhere', element: createElement(ToastHost) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on(`GET ${PEOPLE_URL}`, () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup }); show(true); });
  await m.settle();
  return Object.assign(m, { go: (to: string) => act(async () => { await router.navigate(to); }) });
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
const chip = async (m: M, name: string) => { await press(byText(form(m), 'button', name)); await tick(); };
/** The last button: it is there on the one page, and on the last step when guided. */
const last = (m: M) => byText(form(m), 'button', 'Add this person')!;
/** Gets the last button on screen and presses it. */
async function add(m: M, view: View) {
  if (view === 'guided') { await toEnd(m); await submit(m); } else await press(last(m));
  await tick();
}
/** Holds every answer to an add until the test gives it: success, a refusal, or a connection that was lost. */
function held(m: M) {
  const answers: { give: (r: Response) => void; drop: (e: Error) => void }[] = [];
  m.net.on(`POST ${PEOPLE_URL}`, () => new Promise<Response>((give, drop) => { answers.push({ give, drop }); }));
  const settle = async (what: () => void) => { await act(async () => { what(); }); await tick(); };
  const yes = (i: number, name: string) => settle(() => answers[i].give(new Response(JSON.stringify({ ...NEW, name }), { status: 201, headers: { 'x-change-id': `c${i}` } })));
  const no = (i: number) => settle(() => answers[i].give(json(400, { error: 'Not this one.' })));
  const lost = (i: number) => settle(() => answers[i].drop(new TypeError('fetch failed')));
  return { yes, no, lost };
}
/** Opens the name field: it is on the second step when guided. */
async function toName(m: M, view: View) {
  if (view === 'guided' && step(m) === '1') await next(m);
  return control(m, 'Name');
}

const KEPT = 'This person was not added. What you filled in is kept.';
const AGAIN = 'Open the form again';
const REFUSED = 'Not this one.';
const CLOSED = 'Closed. This person was not added.';
const JOB = 'What should this person do?';
const focused = () => (document.activeElement as unknown as Node_ | null);
const pressAndDraw = async (m: M, label: string) => { await press(button(m, label)); await tick(); };

/** A ready-made job, a changed job line and a typed name, sent and then closed. */
async function sendAndClose(m: M, view: View) {
  await open(m);
  await chip(m, 'Docs writer');
  await type(control(m, JOB), 'Watches the builds');
  await type(await toName(m, view), 'Night watch');
  await add(m, view);
  await close(m);
  await tick();
}

for (const view of VIEWS) {
  for (const how of ['a refusal', 'a lost connection'] as const) {
    test(`${how === 'a refusal' ? '(1)(7)' : '(2)(7)'} ${view}: after ${how} the closed form opens again with everything, and is sent once more`, async (t) => {
      const m = await loop(t, view);
      const server = held(m);
      await sendAndClose(m, view);
      assert.ok(!m.view().includes(KEPT), 'nothing is offered while the request is on its way');
      assert.equal(button(m, AGAIN), undefined);
      if (how === 'a refusal') await server.no(0); else await server.lost(0);
      assert.equal(form(m), undefined);
      assert.ok(m.view().includes(KEPT));
      if (how === 'a refusal') assert.ok(m.view().includes(REFUSED));
      else assert.ok(find(m.box, (n) => n.attributes.role === 'alert' && !n.textContent.includes(KEPT) && n.textContent.length > 0), 'the reason is told too');
      // "Add a person" starts empty, and the message stays: it is the only way back.
      await open(m);
      assert.equal(props(control(m, JOB)).value, '');
      assert.ok(m.view().includes(KEPT));
      await close(m);
      await tick();

      await pressAndDraw(m, AGAIN);
      assert.ok(!m.view().includes(KEPT));
      assert.equal(focused()!.textContent, 'Start from a ready-made job');
      assert.equal(focused()!.attributes.tabindex, '-1');
      assert.equal(props(byText(form(m), 'button', 'Docs writer'))['aria-pressed'], true);
      assert.equal(props(control(m, JOB)).value, 'Watches the builds');
      assert.equal(props(await toName(m, view)).value, 'Night watch');
      await add(m, view);
      assert.equal(posts(m).length, 2);
      assert.deepEqual(posts(m)[1].body, posts(m)[0].body);
      await server.yes(1, 'Night watch');
      assert.equal(form(m), undefined);
      assert.ok(m.view().includes('Added Night watch.'));
      assert.equal(button(m, AGAIN), undefined);
      assert.equal(posts(m).length, 2);
    });
  }

  test(`(3) ${view}: a form that is open and filled in is closed with Undo, and neither is lost`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await sendAndClose(m, view);
    await open(m);
    await type(control(m, JOB), 'Reads the notes');
    await type(await toName(m, view), LONG);
    await server.no(0);
    await pressAndDraw(m, AGAIN);
    assert.ok(m.view().includes(CLOSED));
    assert.equal(focused()!.textContent, 'Start from a ready-made job');
    if (view === 'guided') assert.equal(step(m), '1');
    assert.equal(props(control(m, JOB)).value, 'Watches the builds');
    await pressAndDraw(m, 'Undo');
    assert.equal(props(control(m, JOB)).value, 'Reads the notes');
    assert.equal(props(await toName(m, view)).value, LONG);
    // The first form was closed for this one, so it has its own Undo.
    await pressAndDraw(m, 'Undo');
    assert.equal(props(control(m, JOB)).value, 'Watches the builds');
    // Leaving takes away every message that could bring a form back.
    await m.go('/elsewhere');
    await tick();
    assert.equal(button(m, 'Undo'), undefined);
  });

  test(`(3) ${view}: an untouched form that is open goes without a word`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await sendAndClose(m, view);
    await open(m);
    await server.no(0);
    await pressAndDraw(m, AGAIN);
    assert.ok(!m.view().includes(CLOSED));
    assert.equal(button(m, 'Undo'), undefined);
    assert.equal(props(control(m, JOB)).value, 'Watches the builds');
  });

  test(`(4) ${view}: a success after Close brings no button`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await sendAndClose(m, view);
    await server.yes(0, 'Night watch');
    assert.ok(m.view().includes('Added Night watch.'));
    assert.ok(!m.view().includes(KEPT));
    assert.equal(button(m, AGAIN), undefined);
  });

  test(`(5) ${view}: a refusal while the form is still open brings no second message`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await open(m);
    await chip(m, 'Docs writer');
    await add(m, view);
    await server.no(0);
    assert.ok(form(m));
    assert.ok(m.view().includes(REFUSED));
    assert.ok(!m.view().includes(KEPT));
    assert.equal(button(m, AGAIN), undefined);
  });

  for (const [what, to] of [['the page', '/elsewhere'], ['the project', '/projects/p2/loop']] as const) {
    test(`(6) ${view}: leaving ${what} before the refusal offers nothing`, async (t) => {
      const m = await loop(t, view);
      const server = held(m);
      await sendAndClose(m, view);
      await m.go(to);
      await tick();
      await server.no(0);
      assert.ok(!m.view().includes(KEPT));
      assert.equal(button(m, AGAIN), undefined);
    });

    test(`(6) ${view}: leaving ${what} after the refusal takes the message away`, async (t) => {
      const m = await loop(t, view);
      const server = held(m);
      await sendAndClose(m, view);
      await server.no(0);
      assert.ok(m.view().includes(KEPT));
      await m.go(to);
      await tick();
      assert.ok(!m.view().includes(KEPT));
      assert.equal(button(m, AGAIN), undefined);
    });
  }
}
