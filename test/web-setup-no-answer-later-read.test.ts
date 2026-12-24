// Add a project, "Check the promises": after a press that got no answer, "It may still have been done" also goes away when
// only a later read shows that it was done, and after "Go back to the last list". A read that shows no change, a line the
// owner has taken away and a refusal in the server's own words are left as they are. The test moves the clock.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const REFUSAL = { error: 'No computer is connected right now.', tech: 'refused: no machine is ready or running' };
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOKS = { can_draw: true, state: 'done', looks: [{ id: 0, name: 'Night', why: 'Calm.', page: '<p>Night</p>' }], chosen: 0, failure: null, cost_usd: 0 };
const MOCK = { can_make: false, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0 };
const WAIT = { code: 'w', tech: 'queued_tech', plain: 'The computer picks this up soon.' };
const FAILURE = { code: 'f', tech: 'lost', plain: 'The computer stopped answering.' };
const OLD = { id: 'l1', kind: 'promise', text: 'You can add a recipe.', by: 'ai' };
const promisesOf = (lines: object[], over: Record<string, unknown> = {}) => ({ can_make: true, undecided: 0, state: 'done', lines, outdated: false, failure: null, cost_usd: 0, ...over });
const FAILED = promisesOf([], { state: 'failed', failure: FAILURE, back: true });
const WAITING = promisesOf([], { state: 'waiting', wait: WAIT, back: true });
const CONFIRM = { can_confirm: false, state: 'not_ready', missing: 0, items: [], usage: words('confirm_usage_unknown') };
const BASE = '/api/projects/p2';

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'check-promises')!;
const button = (s: Node_, name: string) => all(s).find((n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] ?? n.textContent) === name)!;
const inputs = (s: Node_) => all(s).filter((x) => x.nodeName === 'INPUT');
const type = async (n: Node_, value: string) => { await act(async () => { props(n).onChange({ target: { value } }); }); await flush(); };
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const focus = async (n: Node_) => { await act(async () => { (n as any).focus(); }); await flush(); };
/** As in a browser: what has the keyboard loses it to the page body when it leaves the page. The harness keeps it. */
function loseKeyboardWithNode(t: TestContext, m: Mounted) {
  const doc = m.box.ownerDocument as any;
  let at: Node_ | null = doc.activeElement;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => (at?.isConnected ? at : doc.body), set: (n) => { at = n; } });
  t.after(() => Object.defineProperty(doc, 'activeElement', { configurable: true, writable: true, enumerable: true, value: null }));
}

/** The setup page. Every change is held, and the clock stands still once `freeze` is called. */
async function page(t: TestContext, promises: object = promisesOf([OLD])) {
  connection.report(true);
  const server = { promises };
  const held: ((answer: unknown) => void)[] = [];
  const hold = () => new Promise<unknown>((end) => { held.push(end); });
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  loseKeyboardWithNode(t, m);
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on(`GET ${BASE}/start-talk`, () => TALK);
  m.net.on(`GET ${BASE}/looks`, () => LOOKS);
  m.net.on(`GET ${BASE}/mock`, () => MOCK);
  m.net.on(`GET ${BASE}/promises`, () => server.promises);
  m.net.on(`GET ${BASE}/confirm`, () => CONFIRM);
  for (const k of ['POST promises/lines', 'PATCH promises/lines/l1', 'DELETE promises/lines/l1', 'POST promises/back']) {
    const [method, path] = k.split(' ');
    m.net.on(`${method} ${BASE}/${path}`, hold);
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const tap = async (n: Node_) => { await press(n); await flush(); };
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === `${BASE}/promises`).length;
  /** No answer within the limit: the press gives up and the lists are read again. */
  const giveUp = async () => { const before = reads(); await tick(SEND_LIMIT_MS); await tick(100); assert.ok(reads() > before, 'the list was read again'); };
  const answer = async (value: unknown) => { await act(async () => { held.at(-1)!(value); }); await flush(); await tick(100); };
  const reread = async () => { const before = reads(); await act(async () => markStale()); await flush(); assert.ok(reads() > before, 'the list was read again'); };
  const promisesSection = () => section(m);
  /** The field under "Your app will". */
  const addField = () => inputs(promisesSection()).find((n) => all(promisesSection()).some((l) => l.nodeName === 'LABEL' && l.textContent === 'Add to what your app will do' && l.attributes.for === n.attributes.id))!;
  const said = () => promisesSection().textContent.includes(PLAIN);
  const heading = () => find(promisesSection(), (n) => n.nodeName === 'H2')!;
  return { m, server, freeze, tap, giveUp, answer, reread, section: promisesSection, addField, said, heading };
}
type Page = Awaited<ReturnType<typeof page>>;

const SENT = 'You can print a recipe.';
const SAVED = 'You can add two recipes.';
const openEdit = (p: Page) => inputs(p.section()).find((n) => n !== p.addField() && String(props(n).value).startsWith('You can add'));
/** A field that is neither the one added to nor the one of an edit. */
const otherField = (p: Page) => inputs(p.section()).at(-1)!;

interface Change {
  name: string;
  press: (p: Page) => Promise<void>;
  /** What the server holds when the request did arrive. */
  after: object[];
  /** The page still holds what was sent. */
  kept: (p: Page) => void;
  /** The page shows that it was done, and where the keyboard went from the refusal. */
  done: (p: Page) => void;
}
const ADD: Change = {
  name: 'Add',
  press: async (p) => { await type(p.addField(), `  ${SENT} `); await p.tap(button(p.section(), 'Add')); },
  after: [OLD, { id: 'l2', kind: 'promise', text: SENT, by: 'owner' }],
  kept: (p) => assert.equal(props(p.addField()).value, `  ${SENT} `),
  done: (p) => { assert.equal(props(p.addField()).value, ''); assert.ok(focused(p.m) === p.addField()); },
};
const SAVE: Change = {
  name: 'Save',
  press: async (p) => { await p.tap(button(p.section(), `Change: ${OLD.text}`)); await type(openEdit(p)!, SAVED); await p.tap(button(p.section(), 'Save')); },
  after: [{ ...OLD, text: SAVED, by: 'owner' }],
  kept: (p) => assert.equal(props(openEdit(p)!).value, SAVED),
  done: (p) => { assert.equal(openEdit(p), undefined); assert.ok(focused(p.m) === button(p.section(), `Change: ${SAVED}`)); },
};
const REMOVE: Change = {
  name: 'Remove',
  press: (p) => p.tap(button(p.section(), `Remove: ${OLD.text}`)),
  after: [],
  kept: (p) => assert.ok(button(p.section(), `Remove: ${OLD.text}`)),
  done: (p) => { assert.ok(!p.section().textContent.includes(OLD.text)); assert.ok(focused(p.m) === p.heading()); },
};

/** Sends the change, gets no answer, and reads a list that does not show it yet. */
async function inDoubt(t: TestContext, c: Change) {
  const p = await page(t);
  p.freeze();
  await c.press(p);
  await p.giveUp();
  assert.ok(p.said());
  c.kept(p);
  return p;
}

for (const c of [ADD, SAVE, REMOVE]) {
  test(`${c.name} without an answer, shown done by the second read: the sentence goes and what was sent is tidied away`, async (t) => {
    const p = await inDoubt(t, c);
    p.server.promises = promisesOf(c.after);
    await p.reread();
    assert.ok(!p.said());
    c.done(p);
  });

  test(`${c.name} without an answer, shown done only by the third read: the same`, async (t) => {
    const p = await inDoubt(t, c);
    await p.reread();
    assert.ok(p.said());
    c.kept(p);
    p.server.promises = promisesOf(c.after);
    await p.reread();
    assert.ok(!p.said());
    c.done(p);
  });

  test(`${c.name} without an answer, a later read fails: everything stays, and the read after it is looked at`, async (t) => {
    const p = await inDoubt(t, c);
    p.m.net.on(`GET ${BASE}/promises`, () => json(500, REFUSAL));
    await p.reread();
    assert.ok(p.said());
    c.kept(p);
    p.server.promises = promisesOf(c.after);
    p.m.net.on(`GET ${BASE}/promises`, () => p.server.promises);
    await p.reread();
    assert.ok(!p.said());
    c.done(p);
  });

  test(`${c.name} without an answer, the keyboard put in another field before the later read: it stays there`, async (t) => {
    const p = await inDoubt(t, c);
    await focus(otherField(p));
    const there = focused(p.m);
    p.server.promises = promisesOf(c.after);
    await p.reread();
    assert.ok(!p.said());
    assert.ok(focused(p.m) === there && there === otherField(p));
  });
}

test('Add without an answer, other text typed before the later read: the sentence goes and the text stays', async (t) => {
  const p = await inDoubt(t, ADD);
  await type(p.addField(), 'You can share a recipe.');
  p.server.promises = promisesOf(ADD.after);
  await p.reread();
  assert.ok(!p.said());
  assert.equal(props(p.addField()).value, 'You can share a recipe.');
});

test('Save without an answer, closed with Cancel after the first read: a later read that shows it moves no keyboard and opens nothing', async (t) => {
  const p = await inDoubt(t, SAVE);
  await p.tap(button(p.section(), 'Cancel'));
  assert.ok(!p.said());
  // The keyboard nowhere, so that a hand-over by the later read would show.
  await focus(p.m.box.ownerDocument.body as unknown as Node_);
  const there = focused(p.m);
  p.server.promises = promisesOf(SAVE.after);
  await p.reread();
  assert.ok(p.section().textContent.includes(SAVED));
  assert.equal(openEdit(p), undefined);
  assert.ok(focused(p.m) === there);
});

test('Add without an answer, pressed again after the first read: a later read changes nothing while that is sent', async (t) => {
  const p = await inDoubt(t, ADD);
  await p.tap(button(p.section(), 'Add'));
  assert.ok(!p.said());
  await focus(otherField(p));
  p.server.promises = promisesOf(ADD.after);
  await p.reread();
  ADD.kept(p);
  assert.ok(focused(p.m) === otherField(p));
});

// Going back, from a list whose writing failed or still waits.
const BACK = 'Go back to the last list';
async function goBack(t: TestContext, from: object) {
  const p = await page(t, from);
  p.freeze();
  await p.tap(button(p.section(), BACK));
  return p;
}
const isBack = (p: Page) => {
  assert.ok(!p.m.view().includes(PLAIN));
  assert.ok(p.section().textContent.includes(OLD.text));
  assert.ok(focused(p.m) === p.heading(), 'the heading has the keyboard');
};

for (const [name, from, again] of [['failed', FAILED, 'Try again'], ['waiting', WAITING, 'Ask again']] as const) {
  test(`go back from a ${name} list without an answer, shown done by the first read: no sentence, the heading has the keyboard`, async (t) => {
    const p = await goBack(t, from);
    p.server.promises = promisesOf([OLD]);
    await p.giveUp();
    isBack(p);
  });

  test(`go back from a ${name} list without an answer, shown done by a later read: the same`, async (t) => {
    const p = await goBack(t, from);
    await p.giveUp();
    assert.ok(p.said());
    p.server.promises = promisesOf([OLD]);
    await p.reread();
    isBack(p);
  });

  test(`go back from a ${name} list, the finished list read while it is still sent, then no answer: the same`, async (t) => {
    const p = await goBack(t, from);
    p.server.promises = promisesOf([OLD]);
    await p.reread();
    await p.giveUp();
    isBack(p);
  });

  test(`go back from a ${name} list without an answer, the keyboard on ${again} before the list is back: it goes to the heading`, async (t) => {
    const p = await goBack(t, from);
    await p.giveUp();
    await focus(button(p.section(), again));
    p.server.promises = promisesOf([OLD]);
    await p.reread();
    isBack(p);
  });

  test(`go back from a ${name} list without an answer, the keyboard elsewhere before the list is back: it stays there`, async (t) => {
    const p = await goBack(t, from);
    await p.giveUp();
    const outside = all(p.m.box).find((n) => ['INPUT', 'TEXTAREA', 'BUTTON'].includes(n.nodeName) && !all(p.section()).includes(n))!;
    await focus(outside);
    p.server.promises = promisesOf([OLD]);
    await p.reread();
    assert.ok(!p.said());
    assert.ok(focused(p.m) === outside);
  });
}

test('go back without an answer, and the list still shows the failure: the sentence and both buttons stay', async (t) => {
  const p = await goBack(t, FAILED);
  await p.giveUp();
  await p.reread();
  await p.reread();
  assert.ok(p.said());
  assert.ok(button(p.section(), 'Try again'));
  assert.ok(button(p.section(), BACK));
});

for (const [name, from, send] of [
  ['Add', promisesOf([OLD]), ADD.press],
  ['going back', FAILED, (p: Page) => p.tap(button(p.section(), BACK))],
] as const) {
  test(`${name}: a refusal in the server's own words stays after two later reads`, async (t) => {
    const p = await page(t, from);
    p.freeze();
    await send(p);
    await p.answer(json(409, REFUSAL));
    p.server.promises = promisesOf(name === 'Add' ? ADD.after : [OLD], name === 'Add' ? {} : { state: 'failed', failure: FAILURE, back: true });
    await p.reread();
    await p.reread();
    assert.ok(p.section().textContent.includes(REFUSAL.error));
  });
}
