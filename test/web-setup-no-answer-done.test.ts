// Add a project: after a press that got no answer, "It may still have been done" goes away once the page reads that it was
// done, in "Check the promises" and "Confirm the plan". A read that shows no change, and a refusal in the server's own
// words, stay. The test moves the clock.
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
const OLD = { id: 'l1', kind: 'promise', text: 'You can add a recipe.', by: 'ai' };
const promisesOf = (lines: object[]) => ({ can_make: true, undecided: 0, state: 'done', lines, outdated: false, failure: null, cost_usd: 0 });
const confirmOf = (state: 'ready' | 'confirmed') => ({
  can_confirm: state === 'ready', state, missing: state === 'ready' ? 1 : 0,
  items: [{ kind: 'part', text: 'Recipes', asked_by: 'owner', there: state === 'confirmed' }], usage: words('confirm_usage_unknown'),
});
const BASE = '/api/projects/p2';

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted, id: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === id)!;
const button = (s: Node_, name: string) => all(s).find((n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] ?? n.textContent) === name)!;
const inputs = (s: Node_) => all(s).filter((x) => x.nodeName === 'INPUT');
const alerts = (s: Node_) => all(s).filter((x) => x.attributes.role === 'alert');
const type = async (n: Node_, value: string) => { await act(async () => { props(n).onChange({ target: { value } }); }); await flush(); };
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
/** As in a browser: what has the keyboard loses it to the page body when it leaves the page. The harness keeps it. */
function loseKeyboardWithNode(t: TestContext, m: Mounted) {
  const doc = m.box.ownerDocument as any;
  let at: Node_ | null = doc.activeElement;
  Object.defineProperty(doc, 'activeElement', { configurable: true, get: () => (at?.isConnected ? at : doc.body), set: (n) => { at = n; } });
  t.after(() => Object.defineProperty(doc, 'activeElement', { configurable: true, writable: true, enumerable: true, value: null }));
}

/** The setup page. Every change is held, and the clock stands still once `freeze` is called. */
async function page(t: TestContext) {
  connection.report(true);
  const server = { promises: promisesOf([OLD]), confirm: confirmOf('ready') };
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
  for (const k of ['promises', 'confirm'] as const) m.net.on(`GET ${BASE}/${k}`, () => server[k]);
  for (const k of ['POST promises/lines', 'PATCH promises/lines/l1', 'DELETE promises/lines/l1', 'POST confirm']) {
    const [method, path] = k.split(' ');
    m.net.on(`${method} ${BASE}/${path}`, hold);
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const tap = async (n: Node_) => { await press(n); await flush(); };
  /** No answer within the limit: the press gives up and the lists are read again. */
  const giveUp = async () => { await tick(SEND_LIMIT_MS); await tick(100); };
  const answer = async (value: unknown) => { await act(async () => { held.at(-1)!(value); }); await flush(); await tick(100); };
  /** Holds the next reads of the promises back; the returned call lets them through. */
  const holdRead = () => {
    let open = () => {};
    const gate = new Promise<void>((r) => { open = r; });
    m.net.on(`GET ${BASE}/promises`, async () => { await gate; return server.promises; });
    return async () => { await act(async () => open()); await flush(); };
  };
  const reread = async () => { await act(async () => markStale()); await flush(); };
  const confirm = () => section(m, 'confirm-plan');
  const promises = () => section(m, 'check-promises');
  /** The field under "Your app will". */
  const addField = () => inputs(promises()).find((n) => all(promises()).some((l) => l.nodeName === 'LABEL' && l.textContent === 'Add to what your app will do' && l.attributes.for === n.attributes.id))!;
  return { m, server, freeze, tap, giveUp, answer, holdRead, reread, confirm, promises, addField };
}
type Page = Awaited<ReturnType<typeof page>>;

const SENT = 'You can print a recipe.';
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
const openEdit = (p: Page) => inputs(p.promises()).find((n) => props(n).value !== undefined && n !== p.addField() && props(n).value.startsWith('You can add'));
const CHANGES: Change[] = [
  {
    name: 'Add',
    press: async (p) => { await type(p.addField(), `  ${SENT} `); await p.tap(button(p.promises(), 'Add')); },
    after: [OLD, { id: 'l2', kind: 'promise', text: SENT, by: 'owner' }],
    kept: (p) => assert.equal(props(p.addField()).value, `  ${SENT} `),
    done: (p) => { assert.equal(props(p.addField()).value, ''); assert.ok(focused(p.m) === p.addField()); },
  },
  {
    name: 'Save',
    press: async (p) => { await p.tap(button(p.promises(), `Change: ${OLD.text}`)); await type(openEdit(p)!, 'You can add two recipes.'); await p.tap(button(p.promises(), 'Save')); },
    after: [{ ...OLD, text: 'You can add two recipes.', by: 'owner' }],
    kept: (p) => assert.equal(props(openEdit(p)!).value, 'You can add two recipes.'),
    done: (p) => { assert.equal(openEdit(p), undefined); assert.ok(focused(p.m) === button(p.promises(), 'Change: You can add two recipes.')); },
  },
  {
    name: 'Remove',
    press: (p) => p.tap(button(p.promises(), `Remove: ${OLD.text}`)),
    after: [],
    kept: (p) => assert.ok(button(p.promises(), `Remove: ${OLD.text}`)),
    done: (p) => { assert.ok(!p.promises().textContent.includes(OLD.text)); assert.equal(focused(p.m).textContent, 'Check the promises'); },
  },
];

test('confirm without an answer, then confirmed: the confirmed line stands alone and has the keyboard', async (t) => {
  const p = await page(t);
  p.freeze();
  await p.tap(button(p.confirm(), 'Confirm the plan'));
  p.server.confirm = confirmOf('confirmed'); // the server took the request; only its answer was lost
  await p.giveUp();
  assert.ok(p.confirm().textContent.includes('Confirmed. It is in your plan now.'));
  assert.ok(!p.m.view().includes(PLAIN));
  assert.equal(focused(p.m).textContent, 'Confirmed. It is in your plan now.');
});

test('confirm without an answer, confirmed only by a later read: the same', async (t) => {
  const p = await page(t);
  p.freeze();
  await p.tap(button(p.confirm(), 'Confirm the plan'));
  await p.giveUp();
  assert.ok(focused(p.m) === alerts(p.confirm())[0]);
  p.server.confirm = confirmOf('confirmed');
  await p.reread();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.equal(focused(p.m).textContent, 'Confirmed. It is in your plan now.');
});

test('confirm without an answer, and nothing changed: the sentence stays', async (t) => {
  const p = await page(t);
  p.freeze();
  await p.tap(button(p.confirm(), 'Confirm the plan'));
  await p.giveUp();
  assert.ok(p.confirm().textContent.includes(PLAIN));
});

test('confirm: a refusal in the server\'s own words stays after a read that shows it confirmed', async (t) => {
  const p = await page(t);
  p.freeze();
  await p.tap(button(p.confirm(), 'Confirm the plan'));
  await p.answer(json(409, REFUSAL));
  p.server.confirm = confirmOf('confirmed');
  await p.reread();
  assert.ok(p.confirm().textContent.includes('Confirmed. It is in your plan now.'));
  assert.ok(p.confirm().textContent.includes(REFUSAL.error));
});

for (const c of CHANGES) {
  test(`${c.name} without an answer that was done: the sentence goes and what was sent is tidied away`, async (t) => {
    const p = await page(t);
    p.freeze();
    await c.press(p);
    p.server.promises = promisesOf(c.after);
    await p.giveUp();
    assert.ok(!p.m.view().includes(PLAIN));
    c.done(p);
  });

  test(`${c.name} without an answer, and nothing changed: the sentence and the text stay`, async (t) => {
    const p = await page(t);
    p.freeze();
    await c.press(p);
    await p.giveUp();
    assert.ok(p.promises().textContent.includes(PLAIN));
    c.kept(p);
  });

  test(`${c.name}: a refusal in the server's own words stays after a read`, async (t) => {
    const p = await page(t);
    p.freeze();
    await c.press(p);
    p.server.promises = promisesOf(c.after);
    await p.answer(json(409, REFUSAL));
    await p.reread();
    assert.ok(p.promises().textContent.includes(REFUSAL.error));
  });

  test(`${c.name} without an answer, and the read fails: everything stays`, async (t) => {
    const p = await page(t);
    p.freeze();
    await c.press(p);
    p.m.net.on(`GET ${BASE}/promises`, () => json(500, REFUSAL));
    await p.giveUp();
    assert.ok(p.promises().textContent.includes(PLAIN));
    c.kept(p);
  });
}

test('Add without an answer: text typed meanwhile stays', async (t) => {
  const p = await page(t);
  p.freeze();
  await CHANGES[0]!.press(p);
  await type(p.addField(), 'You can share a recipe.');
  p.server.promises = promisesOf(CHANGES[0]!.after);
  await p.giveUp();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.equal(props(p.addField()).value, 'You can share a recipe.');
});

test('Save without an answer: an edit typed further stays open', async (t) => {
  const p = await page(t);
  p.freeze();
  await CHANGES[1]!.press(p);
  await type(openEdit(p)!, 'You can add three recipes.');
  p.server.promises = promisesOf(CHANGES[1]!.after);
  await p.giveUp();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.equal(props(openEdit(p)!).value, 'You can add three recipes.');
  assert.ok(focused(p.m) === openEdit(p));
});

// The keyboard, when the person did something else while the request was on its way.
const [, SAVE, REMOVE] = CHANGES as [Change, Change, Change];
const SAVED = 'You can add two recipes.';
const focus = async (n: Node_) => { await act(async () => { (n as any).focus(); }); await flush(); };
const key = async (n: Node_, name: string) => { await act(async () => { props(n).onKeyDown({ key: name, preventDefault() {} }); }); await flush(); };
const otherField = (p: Page) => inputs(p.promises()).at(-1)!;

for (const [how, close] of [
  ['Cancel', (p: Page) => p.tap(button(p.promises(), 'Cancel'))],
  ['Escape', (p: Page) => key(openEdit(p)!, 'Escape')],
] as const) {
  test(`Save without an answer that was done, closed with ${how} while it was sent: the keyboard goes to the line's own control`, async (t) => {
    const p = await page(t);
    p.freeze();
    await SAVE.press(p);
    await close(p);
    assert.equal(openEdit(p), undefined);
    p.server.promises = promisesOf(SAVE.after);
    await p.giveUp();
    assert.ok(!p.m.view().includes(PLAIN));
    SAVE.done(p);
  });
}

test('Save without an answer that was done, closed and opened again while it was sent: the edit stays open and has the keyboard', async (t) => {
  const p = await page(t);
  p.freeze();
  await SAVE.press(p);
  await p.tap(button(p.promises(), 'Cancel'));
  await p.tap(button(p.promises(), `Change: ${OLD.text}`));
  await type(openEdit(p)!, 'You can add four recipes.');
  p.server.promises = promisesOf(SAVE.after);
  await p.giveUp();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.equal(props(openEdit(p)!).value, 'You can add four recipes.');
  assert.ok(focused(p.m) === openEdit(p));
});

test('Save without an answer that was done, the keyboard back on Save before the read: it goes to the line\'s own control', async (t) => {
  const p = await page(t);
  p.freeze();
  await SAVE.press(p);
  p.server.promises = promisesOf(SAVE.after);
  const letRead = p.holdRead();
  await p.giveUp();
  assert.ok(focused(p.m) === alerts(p.promises())[0]);
  await focus(button(p.promises(), 'Save'));
  await letRead();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.ok(focused(p.m) === button(p.promises(), `Change: ${SAVED}`));
});

for (const c of CHANGES) {
  test(`${c.name} without an answer that was done, the keyboard moved while it was sent: it does not end on the page body`, async (t) => {
    const p = await page(t);
    p.freeze();
    await c.press(p);
    await focus(otherField(p));
    p.server.promises = promisesOf(c.after);
    await p.giveUp();
    assert.ok(!p.m.view().includes(PLAIN));
    c.done(p);
  });

  test(`${c.name} without an answer that was done, the keyboard moved on before the read: it stays where it was put`, async (t) => {
    const p = await page(t);
    p.freeze();
    await c.press(p);
    p.server.promises = promisesOf(c.after);
    const letRead = p.holdRead();
    await p.giveUp();
    assert.ok(p.promises().textContent.includes(PLAIN));
    await focus(otherField(p));
    await letRead();
    assert.ok(!p.m.view().includes(PLAIN));
    assert.ok(focused(p.m) === otherField(p));
  });

  test(`${c.name}: the list shows it was done while it is still being sent, then no answer: the keyboard is not lost`, async (t) => {
    const p = await page(t);
    p.freeze();
    await c.press(p);
    p.server.promises = promisesOf(c.after);
    await p.reread();
    await p.giveUp();
    assert.ok(!p.m.view().includes(PLAIN));
    c.done(p);
  });
}

for (const [how, move] of [
  ['opened for a change', async () => {}],
  ['opened and closed again', (p: Page) => p.tap(button(p.promises(), 'Cancel'))],
] as const) {
  test(`Remove without an answer that was done, the line ${how} while it was sent: the keyboard goes to the heading`, async (t) => {
    const p = await page(t);
    p.freeze();
    await REMOVE.press(p);
    await p.tap(button(p.promises(), `Change: ${OLD.text}`));
    await move(p);
    p.server.promises = promisesOf(REMOVE.after);
    await p.giveUp();
    assert.ok(!p.m.view().includes(PLAIN));
    REMOVE.done(p);
  });

  test(`Remove without an answer that was done, the line ${how} before the read: the keyboard goes to the heading`, async (t) => {
    const p = await page(t);
    p.freeze();
    await REMOVE.press(p);
    p.server.promises = promisesOf(REMOVE.after);
    const letRead = p.holdRead();
    await p.giveUp();
    await p.tap(button(p.promises(), `Change: ${OLD.text}`));
    await move(p);
    await letRead();
    assert.ok(!p.m.view().includes(PLAIN));
    REMOVE.done(p);
  });
}

test('confirm without an answer, the keyboard moved while it was sent: the confirmed line has it', async (t) => {
  const p = await page(t);
  p.freeze();
  await p.tap(button(p.confirm(), 'Confirm the plan'));
  await focus(p.addField());
  p.server.confirm = confirmOf('confirmed');
  await p.giveUp();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.equal(focused(p.m).textContent, 'Confirmed. It is in your plan now.');
});

test('confirm without an answer, the keyboard back on its button before a read shows it confirmed: the confirmed line has it', async (t) => {
  const p = await page(t);
  p.freeze();
  await p.tap(button(p.confirm(), 'Confirm the plan'));
  await p.giveUp();
  await focus(button(p.confirm(), 'Confirm the plan'));
  p.server.confirm = confirmOf('confirmed');
  await p.reread();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.equal(focused(p.m).textContent, 'Confirmed. It is in your plan now.');
});

test('confirm without an answer, the keyboard moved on before a read shows it confirmed: it stays where it was put', async (t) => {
  const p = await page(t);
  p.freeze();
  await p.tap(button(p.confirm(), 'Confirm the plan'));
  await p.giveUp();
  await focus(p.addField());
  p.server.confirm = confirmOf('confirmed');
  await p.reread();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.ok(focused(p.m) === p.addField());
});

test('confirm: the page shows it confirmed while it is still being sent, then no answer: the confirmed line has the keyboard', async (t) => {
  const p = await page(t);
  p.freeze();
  await p.tap(button(p.confirm(), 'Confirm the plan'));
  p.server.confirm = confirmOf('confirmed');
  await p.reread();
  await p.giveUp();
  assert.ok(!p.m.view().includes(PLAIN));
  assert.equal(focused(p.m).textContent, 'Confirmed. It is in your plan now.');
});
