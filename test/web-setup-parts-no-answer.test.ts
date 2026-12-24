// "Choose a look", "Try the mock", "Check the promises" and "Confirm the plan": a button that gets no answer ends with a
// plain reason, the buttons work again, what was typed stays and the lists are read again. The test moves the clock.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { lockedMock } from '../shared/locked-mock.ts';
import type { Mock } from '../shared/locked-mock.ts';
import { words } from '../shared/words.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';
const REFUSAL = { error: 'No computer is connected right now.', tech: 'refused: no machine is ready or running' };
const NOTE = { tech: 'saved_tech', plain: 'Saved just now.' };
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const WAIT = { code: 'w', tech: 'queued_tech', plain: 'The computer picks this up soon.' };
const FAILURE = { code: 'f', tech: 'lost', plain: 'The computer stopped answering.' };
const LOOKS = [['Paper', 'Calm.'], ['Night', 'Dark.']].map(([name, line]) => ({ name: name!, line: line!, css: 'h1 { margin: 0 }', html: `<main><h1>${name}</h1></main>` }));
const looksOf = (over: Record<string, unknown> = {}) => ({ can_draw: true, state: 'none', looks: [] as typeof LOOKS, chosen: null as number | null, failure: null, cost_usd: 0, ...over });
const drawn = (over: Record<string, unknown> = {}) => looksOf({ state: 'done', looks: LOOKS, ...over });
const MOCK: Mock = { css: 'h1 { margin: 0 }', screens: [{ id: 'list', title: 'Recipes', html: '<main><p id="share">Share</p></main>' }, { id: 'add', title: 'Add', html: '<main><p>Add</p></main>' }], added: [{ screen: 'list', part: 'share', text: 'A share button' }] };
const mockOf = (over: Record<string, unknown> = {}) => ({ can_make: true, state: 'none', page: null as string | null, screens: [] as object[], added: [] as object[], failure: null, cost_usd: 0, ...over });
const madeMock = mockOf({
  state: 'done', page: lockedMock({ title: 'Recipe box', mock: MOCK, removed: [], kept: [] }), screens: [{ id: 'list', title: 'Recipes' }, { id: 'add', title: 'Add' }],
  added: [{ ...MOCK.added[0]!, kept: null }],
});
const promisesOf = (over: Record<string, unknown> = {}) => ({ can_make: true, undecided: 0, state: 'none', lines: [] as object[], outdated: false, failure: null, cost_usd: 0, ...over });
const written = promisesOf({ state: 'done', lines: [{ id: 'l1', kind: 'promise', text: 'You can add a recipe.', by: 'ai' }] });
const confirmOf = (state: 'not_ready' | 'ready') => ({
  can_confirm: state === 'ready', state, missing: state === 'ready' ? 1 : 0,
  items: state === 'ready' ? [{ kind: 'part', text: 'Recipes', asked_by: 'owner', there: false }] : [], usage: words('confirm_usage_unknown'),
});
const BASE = '/api/projects/p2';
type Mode = 'simple' | 'advanced';
interface Server { looks: ReturnType<typeof looksOf>; mock: ReturnType<typeof mockOf>; promises: ReturnType<typeof promisesOf>; confirm: ReturnType<typeof confirmOf> }

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted, id: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === id)!;
const button = (s: Node_, name: string) => all(s).find((n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] ?? n.textContent) === name)!;
const field = (s: Node_, name: 'INPUT' | 'TEXTAREA', n = 0) => all(s).filter((x) => x.nodeName === name)[n]!;
const type = async (n: Node_, value: string) => { await act(async () => { props(n).onChange({ target: { value } }); }); await flush(); };
const times = (s: string, part: string) => s.split(part).length - 1;
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;

/** The setup page on a clock that stands still once `freeze` is called. Every change is held until the test answers it. */
async function page(t: TestContext, mode: Mode, o: Partial<Server> = {}) {
  connection.report(true);
  const server: Server = { looks: drawn({ chosen: 0 }), mock: mockOf({ can_make: false }), promises: promisesOf({ can_make: false }), confirm: confirmOf('not_ready'), ...o };
  const held: ((answer: unknown) => void)[] = [];
  const hold = () => new Promise<unknown>((end) => { held.push(end); });
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on(`GET ${BASE}/start-talk`, () => TALK);
  for (const k of ['looks', 'mock', 'promises', 'confirm'] as const) m.net.on(`GET ${BASE}/${k}`, () => server[k]);
  for (const p of ['looks', 'looks/back', 'looks/choose', 'mock', 'mock/back', 'mock/parts', 'promises', 'promises/back', 'promises/lines', 'confirm']) m.net.on(`POST ${BASE}/${p}`, hold);
  m.net.on(`PATCH ${BASE}/promises/lines/l1`, hold);
  m.net.on(`DELETE ${BASE}/promises/lines/l1`, hold);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const tap = async (n: Node_) => { await press(n); await flush(); };
  /** Answers the newest held request, then lets the lists be told to read again. */
  const respond = async (answer: unknown) => { await act(async () => { held.at(-1)!(answer); }); await flush(); await tick(100); };
  const reread = async () => { await act(async () => markStale('loops')); await flush(); };
  const changes = () => m.net.sent.filter((s) => s.method !== 'GET').length;
  const reads = (part: string) => m.net.sent.filter((s) => s.method === 'GET' && s.path === `${BASE}/${part}`).length;
  return { m, server, freeze, tick, tap, respond, reread, changes, reads };
}
type Page = Awaited<ReturnType<typeof page>>;

interface Case {
  name: string; id: string; read: string; server: Partial<Server>; label: string;
  /** What is done before the press: a field is typed in. */
  before?: (p: Page, s: () => Node_) => Promise<void>;
  /** The card, row or line the sentence stands in. */
  stands?: (s: Node_) => Node_;
  /** What was typed is still there. */
  kept?: (s: Node_) => void;
}
const row = (text: string) => (s: Node_) => all(s).find((n) => n.nodeName === 'LI' && n.textContent.includes(text))!;
const CASES: Case[] = [
  { name: 'draw', id: 'choose-look', read: 'looks', server: { looks: looksOf() }, label: 'Draw three examples' },
  {
    name: 'draw others', id: 'choose-look', read: 'looks', server: { looks: drawn() }, label: 'Draw three others',
    before: (_, s) => type(field(s(), 'TEXTAREA'), 'Bigger letters'),
    kept: (s) => assert.equal(props(field(s, 'TEXTAREA')).value, 'Bigger letters'),
  },
  { name: 'go back to examples', id: 'choose-look', read: 'looks', server: { looks: looksOf({ state: 'failed', failure: FAILURE, back: true }) }, label: 'Go back to the last examples' },
  { name: 'choose', id: 'choose-look', read: 'looks', server: { looks: drawn() }, label: 'Choose this look: Night', stands: row('Night') },
  { name: 'make', id: 'try-mock', read: 'mock', server: { mock: mockOf() }, label: 'Make the mock' },
  { name: 'go back to the mock', id: 'try-mock', read: 'mock', server: { mock: mockOf({ state: 'failed', failure: FAILURE, back: true }) }, label: 'Go back to the last mock' },
  { name: 'keep', id: 'try-mock', read: 'mock', server: { mock: madeMock }, label: 'Keep: A share button', stands: row('A share button') },
  { name: 'write', id: 'check-promises', read: 'promises', server: { promises: promisesOf() }, label: 'Write the promises' },
  { name: 'go back to the list', id: 'check-promises', read: 'promises', server: { promises: promisesOf({ state: 'failed', failure: FAILURE, back: true }) }, label: 'Go back to the last list' },
  {
    name: 'change a line', id: 'check-promises', read: 'promises', server: { promises: written }, label: 'Save',
    before: async (p, s) => { await p.tap(button(s(), 'Change: You can add a recipe.')); await type(field(s(), 'INPUT'), 'You can add two recipes.'); },
    stands: (s) => all(s).find((n) => n.nodeName === 'LI')!,
    kept: (s) => assert.equal(props(field(s, 'INPUT')).value, 'You can add two recipes.'),
  },
  { name: 'remove a line', id: 'check-promises', read: 'promises', server: { promises: written }, label: 'Remove: You can add a recipe.', stands: row('You can add a recipe.') },
  {
    name: 'add a line', id: 'check-promises', read: 'promises', server: { promises: written }, label: 'Add',
    before: (_, s) => type(field(s(), 'INPUT'), 'You can print a recipe.'),
    // The list of what the app will do, not the one of what is not included.
    stands: (s) => all(s).find((n) => n.nodeName === 'H3' && n.textContent === 'Your app will')!.parentNode as Node_,
    kept: (s) => assert.equal(props(field(s, 'INPUT')).value, 'You can print a recipe.'),
  },
  { name: 'confirm', id: 'confirm-plan', read: 'confirm', server: { confirm: confirmOf('ready') }, label: 'Confirm the plan' },
];

async function start(t: TestContext, mode: Mode, c: Case) {
  const p = await page(t, mode, c.server);
  const s = () => section(p.m, c.id);
  await c.before?.(p, s);
  p.freeze();
  await p.tap(button(s(), c.label));
  return { ...p, s };
}

for (const mode of ['simple', 'advanced'] as const) {
  const said = mode === 'simple' ? PLAIN : TECH;
  const other = mode === 'simple' ? TECH : PLAIN;
  for (const c of CASES) {
    test(`${mode}, ${c.name} without an answer: the sentence, a new read, and the button works again`, async (t) => {
      const p = await start(t, mode, c);
      assert.equal(p.changes(), 1);
      const reads = p.reads(c.read);
      await p.tick(SEND_LIMIT_MS - 1);
      await p.tap(button(p.s(), c.label));
      assert.equal(p.changes(), 1, 'still waiting, so the second press sends nothing');
      assert.ok(!p.m.view().includes(said));
      await p.tick(1);
      assert.equal(times(p.m.view(), said), 1);
      assert.ok(!p.m.view().includes(other));
      if (c.stands) assert.ok(c.stands(p.s()).textContent.includes(said), 'beside what was pressed');
      c.kept?.(p.s());
      assert.ok(p.reads(c.read) > reads, 'read again');
      assert.ok(!p.s().textContent.includes('Saving…'));
      await p.tap(button(p.s(), c.label));
      assert.equal(p.changes(), 2);
    });

    test(`${mode}, ${c.name}: a refusal says its own reason`, async (t) => {
      const p = await start(t, mode, c);
      await p.respond(json(409, REFUSAL));
      const view = p.m.view();
      assert.equal(times(view, mode === 'simple' ? REFUSAL.error : REFUSAL.tech), 1);
      assert.ok(!view.includes(said));
    });
  }

  test(`${mode}: Confirm says Saving… and keeps the keyboard on its button, which is off`, async (t) => {
    const p = await page(t, mode, { confirm: confirmOf('ready') });
    const s = () => section(p.m, 'confirm-plan');
    p.freeze();
    const pressed = button(s(), 'Confirm the plan');
    await p.tap(pressed);
    const line = all(s()).find((n) => n.attributes.role === 'status' && n.textContent === 'Saving…')!;
    assert.equal(pressed.attributes['aria-disabled'], 'true');
    assert.equal(pressed.attributes['aria-describedby'], line.attributes.id);
    assert.ok(!props(pressed).disabled);
    assert.ok(focused(p.m) === pressed);
    await p.tick(SEND_LIMIT_MS);
    assert.ok(!s().textContent.includes('Saving…'));
    assert.equal(pressed.attributes['aria-disabled'], undefined);
  });
}

const WAITS: [string, string, keyof Server, () => Partial<Server>, () => Partial<Server>][] = [
  ['draw', 'Draw three examples', 'looks', () => ({ looks: looksOf({ state: 'waiting', wait: WAIT }) }), () => ({ looks: drawn() })],
  ['make', 'Make the mock', 'mock', () => ({ mock: mockOf({ state: 'waiting', wait: WAIT }) }), () => ({ mock: madeMock })],
  ['write', 'Write the promises', 'promises', () => ({ promises: promisesOf({ state: 'waiting', wait: WAIT }) }), () => ({ promises: written })],
];
for (const [name, label, part, waiting, done] of WAITS) {
  test(`${name} that was made after all shows its wait, and the sentence goes when the wait ends`, async (t) => {
    const c = CASES.find((x) => x.label === label)!;
    const p = await start(t, 'simple', c);
    Object.assign(p.server, waiting()); // the server took the request; only its answer was lost
    await p.tick(SEND_LIMIT_MS);
    assert.ok(p.s().textContent.includes(WAIT.plain));
    assert.ok(p.s().textContent.includes(PLAIN));
    Object.assign(p.server, done());
    await p.reread();
    assert.ok(!p.s().textContent.includes(WAIT.plain), part);
    assert.ok(!p.m.view().includes(PLAIN));
  });
}

const reply = { changeId: 'c1', note: NOTE };
for (const name of ['choose', 'keep', 'change a line', 'remove a line', 'add a line', 'confirm']) {
  test(`${name}: an answer just before the limit counts, with its Undo`, async (t) => {
    const p = await start(t, 'simple', CASES.find((x) => x.name === name)!);
    await p.tick(SEND_LIMIT_MS - 1);
    await p.respond(reply);
    assert.ok(p.m.view().includes(NOTE.plain));
    assert.ok(byText(p.m.box, 'button', 'Undo'));
    await p.tick(1);
    assert.ok(!p.m.view().includes(PLAIN));
  });
}

test('draw: an answer just before the limit shows what it brought', async (t) => {
  const p = await start(t, 'simple', CASES[0]!);
  await p.tick(SEND_LIMIT_MS - 1);
  p.server.looks = drawn();
  await p.respond(p.server.looks);
  await p.tick(1);
  assert.ok(button(p.s(), 'Choose this look: Night'));
  assert.ok(!p.m.view().includes(PLAIN));
});
