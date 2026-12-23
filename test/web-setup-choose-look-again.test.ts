// "Choose a look", later on: a refusal that stopped being true goes away, a failed drawing says what it cost, and a
// choice can be taken back once its Undo message is gone. Stubbed answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOKS = [['Paper', 'Calm, like a cookbook.'], ['Night', 'Dark, for the evening.'], ['Market', 'Big cards, like a stall.']]
  .map(([name, line]) => ({ name: name!, line: line!, css: 'h1 { margin: 0 }', html: `<main><h1>${name} recipes</h1></main>` }));
const looksOf = (over: Record<string, unknown> = {}) => ({ can_draw: true, state: 'none', looks: [] as typeof LOOKS, chosen: null as number | null, failure: null, cost_usd: 0, ...over });
const done = (over: Record<string, unknown> = {}) => looksOf({ state: 'done', looks: LOOKS, ...over });
const WAIT = { code: 'looks_wait_pickup', tech: 'looks queued: the machine has not claimed the job yet', plain: 'The computer picks this up within a few seconds.' };
const FAILURE = { code: 'looks_lost', tech: 'looks lost: the lease ran out before the machine answered', plain: 'The computer stopped answering, so no example screens were drawn. Try again.' };
const failed = (cost_usd = 0) => looksOf({ state: 'failed', failure: FAILURE, cost_usd });
const REFUSAL = { error: 'The example screens are being drawn already.', tech: 'looks refused: a looks job is running' };
const CLEARED = { code: 'look_cleared', tech: 'look cleared: no look is chosen', plain: 'No look is chosen now.' };
const PATH = '/api/projects/p2/looks';

/** The page against a stub that holds one draft, its talk and its example screens. */
async function page(t: TestContext, looks: ReturnType<typeof looksOf>) {
  const server = { looks, refuse: false };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => TALK);
  m.net.on(`GET ${PATH}`, () => server.looks);
  m.net.on(`POST ${PATH}`, () => (server.refuse ? json(409, REFUSAL) : server.looks));
  m.net.on(`POST ${PATH}/choose`, (b) => {
    if (server.refuse) return json(409, REFUSAL);
    server.looks = { ...server.looks, chosen: b.look };
    return json(200, { changeId: 'u9', note: CLEARED });
  });
  m.net.on('POST /api/undo/u9', () => { server.looks = { ...server.looks, chosen: 1 }; return { ok: true }; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  /** The computer moves the drawing on, and a topic announces it. */
  const becomes = async (next: ReturnType<typeof looksOf>) => {
    server.looks = next;
    await act(async () => markStale('loops'));
    await m.settle();
  };
  return Object.assign(m, { server, becomes });
}

const all = (n: Node_) => n.all() as Node_[];
const chooser = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'choose-look')!;
const button = (m: Mounted, label: string) => byText(chooser(m), 'button', label);
const named = (m: Mounted, name: string) => find(chooser(m), (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === name)!;
const click = async (m: Mounted, n: Node_ | undefined) => { await press(n); await m.settle(); };
const cards = (m: Mounted) => all(chooser(m)).filter((n) => n.nodeName === 'LI');
const alerts = (m: Mounted) => all(chooser(m)).filter((n) => n.attributes.role === 'alert');
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;

test('a refused Ask again is gone once the drawing has failed, and a refused Try again stays', async (t) => {
  const m = await page(t, looksOf({ state: 'waiting', wait: WAIT }));
  m.server.refuse = true;
  await click(m, button(m, 'Ask again'));
  assert.equal(alerts(m).length, 1);
  await m.becomes(looksOf({ state: 'drawing' }));
  await m.becomes(failed());
  assert.ok(button(m, 'Try again'));
  assert.deepEqual(alerts(m), []);

  await click(m, button(m, 'Try again'));
  assert.equal(alerts(m).length, 1);
  await m.becomes(failed());
  assert.equal(alerts(m).length, 1);
  assert.ok(alerts(m)[0]!.textContent.includes(REFUSAL.error));
});

test('a refused Try again stays on a drawing that had failed when the page opened', async (t) => {
  const m = await page(t, failed());
  m.server.refuse = true;
  await click(m, button(m, 'Try again'));
  await m.becomes(failed());
  assert.equal(alerts(m).length, 1);
});

test('a failed drawing that was paid for says what it cost, and a free one says nothing of cost', async (t) => {
  const m = await page(t, failed(0.04));
  assert.ok(chooser(m).textContent.includes('Nothing else was started. Cost: $0.04.'));
  await m.becomes(failed(0));
  assert.ok(button(m, 'Try again'));
  assert.doesNotMatch(chooser(m).textContent, /[Cc]ost|Nothing else was started/);
});

test('Take back clears the choice once, offers Undo, and the keyboard goes to Choose this look', async (t) => {
  const m = await page(t, done({ chosen: 1 }));
  assert.equal(all(chooser(m)).filter((n) => n.attributes['aria-label']?.startsWith('Take back')).length, 1, 'only the chosen card');
  const back = named(m, 'Take back: Night');
  assert.equal(back.textContent, 'Take back');
  assert.ok(cards(m)[1]!.contains(back));
  await act(async () => { (back as any).focus(); props(back).onClick(); props(back).onClick(); });
  await m.settle();
  assert.deepEqual(posts(m), [[`${PATH}/choose`, { look: null }]]);
  assert.ok(m.view().includes(CLEARED.plain));
  assert.ok(!named(m, 'Take back: Night'));
  assert.ok(!byText(chooser(m), 'p', 'Chosen'));
  assert.ok(focused(m) === named(m, 'Choose this look: Night'), 'the keyboard is on the card it was on');
  assert.deepEqual(dialogs(m.box), []);

  await click(m, byText(m.box, 'button', 'Undo'));
  // The app reads everything again a moment after a send.
  await act(async () => { await new Promise((end) => setTimeout(end, 100)); });
  await m.settle();
  assert.deepEqual(posts(m)[1], ['/api/undo/u9', {}]);
  assert.ok(named(m, 'Take back: Night'));
});

test('a refused Take back is said in its card, and the choice stays', async (t) => {
  const m = await page(t, done({ chosen: 2 }));
  m.server.refuse = true;
  await click(m, named(m, 'Take back: Market'));
  assert.equal(alerts(m).length, 1);
  assert.ok(cards(m)[2]!.contains(alerts(m)[0]));
  assert.ok(named(m, 'Take back: Market'));
  assert.deepEqual(dialogs(m.box), []);
});
