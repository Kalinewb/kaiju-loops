// "Add a person": the message after a closed form says "was not added" only when that is known. Without an answer it says
// the person may have been added. Each message names its person and opens that person's form.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PEOPLE_URL = '/api/projects/p1/people';
const JOB = 'What should this person do?';
const AGAIN = 'Open the form again';
const NOT_ADDED = (name: string) => `${name} was not added. What you filled in is kept.`;
const MAYBE = (name: string) => `${name} may have been added. Look at the list of people before you add them again. What you filled in is kept.`;
type View = 'guided' | 'all';

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

async function page(t: TestContext, view: View) {
  connection.report(true);
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  const people: object[] = [];
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on(`GET ${PEOPLE_URL}`, () => ({ people, choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: view }); show(true); });
  await m.settle();

  const answers: { give: (r: Response) => void; drop: (e: Error) => void }[] = [];
  m.net.on(`POST ${PEOPLE_URL}`, () => new Promise<Response>((give, drop) => { answers.push({ give, drop }); }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const tap = async (n: Node_ | undefined) => { await press(n!); await flush(); };
  const button = (label: string) => byText(m.box, 'button', label);
  const form = () => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add a person');
  const control = (label: string) => {
    const l = find(form()!, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
    return find(form()!, (n) => n.attributes.id === l.attributes.for)!;
  };
  const type = async (n: Node_, value: string) => { await act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); }); await flush(); };
  const step = () => /Step (\d) of 5/.exec(form()!.textContent)?.[1];
  const next = async () => { await act(async () => { props(form()!).onSubmit({ preventDefault() {} }); }); await flush(); };
  /** The name field: it is on the second step when guided. */
  const nameField = async () => { if (view === 'guided' && step() === '1') await next(); return control('Name'); };

  /** A ready-made job, a changed job line and a typed name, sent. */
  async function send(name: string) {
    await tap(button('Add a person'));
    await tap(byText(form()!, 'button', 'Docs writer'));
    await type(control(JOB), `Watches for ${name}`);
    await type(await nameField(), name);
    if (view === 'all') await tap(byText(form()!, 'button', 'Add this person'));
    else {
      while (step() !== '5') { const was = step(); await next(); assert.notEqual(step(), was, `stuck at step ${was}`); }
      await next();
    }
  }
  const close = () => tap(button('Close'));

  const posts = () => m.net.sent.filter((s) => s.method === 'POST' && s.path === PEOPLE_URL);
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === PEOPLE_URL).length;
  /** The message that says exactly this, with its buttons. */
  const message = (said: string) => find(m.box, (n) => n.attributes.role === 'alert' && n.textContent.startsWith(said));
  const settle = async (what: () => void) => { await act(async () => { what(); }); await flush(); };
  const refuse = (i: number) => settle(() => answers[i].give(json(400, { error: 'Not this one.' })));
  const lose = (i: number) => settle(() => answers[i].drop(new TypeError('fetch failed')));
  return { m, people, tick, tap, button, form, control, nameField, send, close, posts, reads, message, refuse, lose };
}

for (const view of ['guided', 'all'] as const) {
  test(`(1)(2) ${view}: a closed form with no answer says the person may have been added, and the list is read once`, async (t) => {
    const a = await page(t, view);
    await a.send('Night watch');
    await a.close();
    const reads = a.reads();
    // The server did add them: the read after the limit shows it.
    a.people.push({ id: 'n1', template: 'docs-writer', name: 'Night watch', jobLine: 'Stored by the server.', instructions: '', may: 'read', runs: 'every_change',
      runsArg: null, providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1 });
    await a.tick(SEND_LIMIT_MS - 1);
    assert.equal(a.message(MAYBE('Night watch')), undefined, 'still waiting');
    await a.tick(1);
    assert.ok(a.message(MAYBE('Night watch')));
    assert.ok(!a.m.view().includes('was not added'));
    assert.equal(a.reads() - reads, 1, 'read again, once');
    assert.ok(a.m.view().includes('Stored by the server.'), 'the new person is in the list');
    await a.tick(SEND_LIMIT_MS);
    assert.ok(a.message(MAYBE('Night watch')), 'the message stays');
    assert.equal(a.posts().length, 1, 'nothing is sent by itself');
  });

  test(`(3) ${view}: after no answer the form opens again with everything, and nothing is sent`, async (t) => {
    const a = await page(t, view);
    await a.send('Night watch');
    await a.close();
    await a.tick(SEND_LIMIT_MS);
    await a.tap(a.button(AGAIN));
    assert.equal(a.message(MAYBE('Night watch')), undefined);
    assert.equal(props(byText(a.form()!, 'button', 'Docs writer'))['aria-pressed'], true);
    assert.equal(props(a.control(JOB)).value, 'Watches for Night watch');
    assert.equal(props(await a.nameField()).value, 'Night watch');
    assert.equal(a.posts().length, 1);
  });

  for (const how of ['a refusal', 'a dropped connection'] as const) {
    test(`(4) ${view}: after ${how} the message says the person was not added`, async (t) => {
      const a = await page(t, view);
      await a.send('Night watch');
      await a.close();
      if (how === 'a refusal') await a.refuse(0); else await a.lose(0);
      assert.ok(a.message(NOT_ADDED('Night watch')));
      assert.ok(!a.m.view().includes('may have been added'));
    });
  }

  test(`(5) ${view}: two failed adds give two messages, and each button opens its own form`, async (t) => {
    const a = await page(t, view);
    await a.send('Night watch');
    await a.close();
    await a.refuse(0);
    await a.send('Day watch');
    await a.close();
    await a.tick(SEND_LIMIT_MS);
    const again = (said: string) => byText(a.message(said)!, 'button', AGAIN);
    for (const [said, name] of [[NOT_ADDED('Night watch'), 'Night watch'], [MAYBE('Day watch'), 'Day watch']] as const) {
      await a.tap(again(said));
      assert.equal(props(a.control(JOB)).value, `Watches for ${name}`);
      assert.equal(props(await a.nameField()).value, name);
    }
  });

  test(`(6) ${view}: with the form still open there is no second message`, async (t) => {
    const a = await page(t, view);
    await a.send('Night watch');
    await a.tick(SEND_LIMIT_MS);
    assert.ok(a.form());
    assert.ok(a.m.view().includes('VibMngr did not answer in time.'));
    assert.equal(a.button(AGAIN), undefined);
    assert.ok(!a.m.view().includes('may have been added'));
  });

  test(`(7) ${view}: a name that holds markup is shown as those characters`, async (t) => {
    const a = await page(t, view);
    const name = '<img src=x onerror=alert(1)>';
    await a.send(name);
    await a.close();
    await a.tick(SEND_LIMIT_MS);
    assert.ok(a.message(MAYBE(name)));
    assert.equal(find(a.m.box, (n) => n.nodeName === 'IMG'), undefined);
  });
}
