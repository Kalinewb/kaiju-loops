// "Add a person": Close offers Undo for what was filled in, and the line under the form is worded for the mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { PERSON_TEMPLATES } = await import('../shared/presets.ts');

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

const CLOSED = 'Closed. This person was not added.';
const focused = () => (document.activeElement as unknown as Node_ | null);
const undo = async (m: M) => { await press(button(m, 'Undo')); await tick(); };

for (const view of VIEWS) {
  test(`(1)(6) ${view}: Close and Undo bring back the job, the name and the refused text`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await open(m);
    await chip(m, 'Docs writer');
    const job = 'What should this person do?';
    await type(control(m, job), 'Watches the builds');
    await type(await toName(m, view), LONG);
    await close(m);
    await tick();
    assert.equal(form(m), undefined);
    assert.ok(m.view().includes(CLOSED));
    assert.equal(focused(), button(m, 'Add a person'));
    await undo(m);
    assert.ok(m.view().includes('The form is open again.'));
    assert.equal(focused()!.textContent, 'Start from a ready-made job');
    assert.equal(focused()!.attributes.tabindex, '-1');
    if (view === 'guided') assert.equal(step(m), '1');
    assert.equal(props(byText(form(m), 'button', PERSON_TEMPLATES['docs-writer'].name))['aria-pressed'], true);
    assert.equal(props(control(m, job)).value, 'Watches the builds');
    const name = await toName(m, view);
    assert.equal(props(name).value, LONG);
    assert.equal(props(name)['aria-invalid'], true);
    await type(name, 'Night watch');
    // The last ready-made job came back too: another one does not keep its values as if they were typed.
    if (view === 'guided') await press(byText(form(m), 'button', 'Back'));
    await chip(m, 'Security auditor');
    await add(m, view);
    assert.equal(posts(m).length, 1);
    assert.equal(posts(m)[0].body.name, 'Night watch');
    assert.equal(posts(m)[0].body.job_line, 'Watches the builds');
    assert.equal(posts(m)[0].body.template, 'security-auditor');
    await server.yes(0, 'Night watch');
  });

  test(`(1) ${view}: a ready-made job alone is offered back, and is sent once`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await open(m);
    await chip(m, 'Docs writer');
    await close(m);
    await undo(m);
    await add(m, view);
    assert.equal(posts(m).length, 1);
    assert.equal(posts(m)[0].body.name, PERSON_TEMPLATES['docs-writer'].name);
    await server.yes(0, 'Docs writer');
  });

  test(`(2)(6) ${view}: an untouched form closes without a message`, async (t) => {
    const m = await loop(t, view);
    await open(m);
    await close(m);
    await tick();
    assert.ok(!m.view().includes(CLOSED));
    assert.equal(button(m, 'Undo'), undefined);
    assert.equal(focused(), button(m, 'Add a person'));
  });

  test(`(3) ${view}: closing while the person is being added offers no Undo`, async (t) => {
    const m = await loop(t, view);
    const server = held(m);
    await open(m);
    await chip(m, 'Docs writer');
    await add(m, view);
    await close(m);
    await tick();
    assert.ok(!m.view().includes(CLOSED));
    assert.equal(button(m, 'Undo'), undefined);
    await server.yes(0, 'Docs writer');
    assert.equal(posts(m).length, 1);
  });

  test(`(4) ${view}: opening the form again takes the message away and starts empty`, async (t) => {
    const m = await loop(t, view);
    await open(m);
    await chip(m, 'Docs writer');
    await close(m);
    await open(m);
    assert.ok(!m.view().includes(CLOSED));
    assert.equal(button(m, 'Undo'), undefined);
    assert.equal(props(control(m, 'What should this person do?')).value, '');
  });

  for (const [what, to] of [['the page', '/elsewhere'], ['the project', '/projects/p2/loop']] as const) {
    test(`(5) ${view}: leaving ${what} takes the message away`, async (t) => {
      const m = await loop(t, view);
      await open(m);
      await type(control(m, 'What should this person do?'), 'Watches');
      await close(m);
      await tick();
      assert.ok(m.view().includes(CLOSED));
      await m.go(to);
      await tick();
      assert.ok(!m.view().includes(CLOSED));
    });
  }

  test(`(7) ${view}: the problem line is plain in Simple and technical in Advanced`, async (t) => {
    const m = await loop(t, view);
    let providers = [{ value: 'ai1', label: 'My AI' }];
    m.net.on(`GET ${PEOPLE_URL}`, () => ({ people: [], choices: { providers } }));
    const changed = async () => {
      await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
      await tick();
    };
    openStream();
    await changed();
    await open(m);
    await chip(m, 'Docs writer');
    // The AI provider is chosen, and then is no longer among the choices. No field marks that itself.
    const pick = () => inForm(m, (n) => n.nodeName === 'SELECT' && n.textContent.includes('The usual one'));
    while (view === 'guided' && !pick()) await next(m);
    await type(pick()!, 'ai1');
    providers = [];
    await changed();
    await add(m, view);
    assert.equal(posts(m).length, 0);
    const told = () => find(m.box, (n) => n.attributes.role === 'alert' && /Pick one of the choices|not one of/.test(n.textContent))!.textContent;
    const mode = (value: 'simple' | 'advanced') => act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: value, setup: view }); });
    assert.equal(told(), 'Pick one of the choices.');
    await mode('advanced');
    assert.match(told(), /^provider_id: not one of/);
    await mode('simple');
    assert.equal(told(), 'Pick one of the choices.');
  });
}
