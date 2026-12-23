// "Choose a look" and "Try the mock" while a request is on its way: every button that sends one is off with the reason
// 'Saving…' and keeps the keyboard, and nothing more is sent. A refusal in "Choose a look" stays readable when nothing can
// be drawn any more. The keyboard is handed on by one hook. Stubbed answers that the test holds back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { lockedMock } from '../shared/locked-mock.ts';
import type { Mock } from '../shared/locked-mock.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const TALK = { state: 'summary', idea: 'Recipes', answered: [], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 };
const LOOKS = [['Paper', 'Calm.'], ['Night', 'Dark.']].map(([name, line]) => ({ name: name!, line: line!, css: 'h1 { margin: 0 }', html: `<main><h1>${name}</h1></main>` }));
const looksOf = (over: Record<string, unknown> = {}) => ({ can_draw: true, state: 'none', looks: [] as typeof LOOKS, chosen: null as number | null, failure: null, cost_usd: 0, ...over });
const drawn = (over: Record<string, unknown> = {}) => looksOf({ state: 'done', looks: LOOKS, ...over });
const MOCK: Mock = { css: 'h1 { margin: 0 }', screens: [{ id: 'list', title: 'Recipes', html: '<main><p id="share">Share</p></main>' }, { id: 'add', title: 'Add', html: '<main><p>Add</p></main>' }], added: [{ screen: 'list', part: 'share', text: 'A share button' }] };
const mockOf = (over: Record<string, unknown> = {}) => ({ can_make: true, state: 'none', page: null as string | null, screens: [] as { id: string; title: string }[], added: [] as object[], failure: null, cost_usd: 0, ...over });
const made = mockOf({
  state: 'done', page: lockedMock({ title: 'Recipe box', mock: MOCK, removed: [], kept: [] }), screens: [{ id: 'list', title: 'Recipes' }, { id: 'add', title: 'Add' }],
  added: [{ ...MOCK.added[0]!, kept: null }], earlier: [{ n: 1, text: 'A dark mode', kept: true }],
});
const WAIT = { code: 'w', tech: 'queued', plain: 'The computer picks this up soon.' };
const FAILURE = { code: 'f', tech: 'lost', plain: 'The computer stopped answering.' };
const REFUSAL = { error: 'No computer is connected right now.', tech: 'looks refused: no machine is ready or running' };
const NOTE = { tech: 'saved', plain: 'Saved.' };
const BASE = '/api/projects/p2';
type Mode = 'simple' | 'advanced';
type Looks_ = ReturnType<typeof looksOf>;

async function page(t: TestContext, mode: Mode, o: { looks?: Looks_; mock?: ReturnType<typeof mockOf> } = {}) {
  const server = { looks: o.looks ?? drawn({ chosen: 0 }), mock: o.mock ?? mockOf({ can_make: false }), refuse: false };
  let waiting: (() => void)[] = [];
  const held = (answer: () => unknown) => new Promise<unknown>((end) => waiting.push(() => end(server.refuse ? json(409, REFUSAL) : answer())));
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: 'Recipes', setup_state: 'setting_up', values: { name: 'Recipes' } }], choices: { machines: [] } }));
  m.net.on(`GET ${BASE}/start-talk`, () => TALK);
  m.net.on(`GET ${BASE}/looks`, () => server.looks);
  m.net.on(`GET ${BASE}/mock`, () => server.mock);
  m.net.on(`GET ${BASE}/promises`, () => ({ can_make: false, undecided: 0, state: 'none', lines: [], outdated: false, failure: null, cost_usd: 0 }));
  for (const p of ['looks', 'looks/back']) m.net.on(`POST ${BASE}/${p}`, () => held(() => server.looks));
  for (const p of ['mock', 'mock/back']) m.net.on(`POST ${BASE}/${p}`, () => held(() => server.mock));
  for (const p of ['looks/choose', 'mock/parts']) m.net.on(`POST ${BASE}/${p}`, () => held(() => ({ changeId: null, note: NOTE })));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  const answer = async () => {
    await act(async () => { waiting.forEach((go) => go()); waiting = []; await new Promise((end) => setTimeout(end, 100)); });
    await m.settle();
  };
  const reread = async () => { await act(async () => markStale('loops')); await m.settle(); };
  return Object.assign(m, { server, answer, reread });
}

const all = (n: Node_) => n.all() as Node_[];
const section = (m: Mounted, id: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === id);
const buttons = (s: Node_) => all(s).filter((n) => n.nodeName === 'BUTTON');
const button = (s: Node_, name: string) => buttons(s).find((n) => (n.attributes['aria-label'] ?? n.textContent) === name)!;
const roles = (s: Node_, role: string) => all(s).filter((n) => n.attributes.role === role);
const saving = (s: Node_) => roles(s, 'status').filter((n) => n.textContent === 'Saving…');
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path);
const off = (n: Node_) => n.attributes['aria-disabled'] === 'true';
/** These send no change, so they stay usable. */
const stays = (n: Node_) => /^(I like this|Not for me|Load again|(Show|Hide) (technical detail|plain wording))/.test(n.attributes['aria-label'] ?? n.textContent);

function allOff(s: Node_) {
  assert.equal(saving(s).length, 1);
  const sending = buttons(s).filter((b) => !stays(b));
  assert.ok(sending.length > 0);
  for (const b of sending) {
    assert.ok(off(b), b.textContent);
    assert.equal(b.attributes['aria-describedby'], saving(s)[0]!.attributes.id);
    assert.ok(!props(b).disabled);
  }
  assert.ok(buttons(s).filter(stays).every((b) => !off(b)));
}

const back = { back: true };
const LOOK_CASES: [string, Looks_, string, string][] = [
  ['draw', looksOf(), 'Draw three examples', 'looks'],
  ['ask again', looksOf({ state: 'waiting', wait: WAIT, ...back }), 'Ask again', 'looks'],
  ['go back while waiting', looksOf({ state: 'waiting', wait: WAIT, ...back }), 'Go back to the last examples', 'looks/back'],
  ['try again', looksOf({ state: 'failed', failure: FAILURE, ...back }), 'Try again', 'looks'],
  ['draw others', drawn(), 'Draw three others', 'looks'],
  ['choose', drawn(), 'Choose this look: Night', 'looks/choose'],
  ['take back', drawn({ chosen: 0 }), 'Take back: Paper', 'looks/choose'],
];
const MOCK_CASES: [string, ReturnType<typeof mockOf>, string, string][] = [
  ['make', mockOf(), 'Make the mock', 'mock'],
  ['ask again', mockOf({ state: 'waiting', wait: WAIT, ...back }), 'Ask again', 'mock'],
  ['go back while waiting', mockOf({ state: 'waiting', wait: WAIT, ...back }), 'Go back to the last mock', 'mock/back'],
  ['try again', mockOf({ state: 'failed', failure: FAILURE, ...back }), 'Try again', 'mock'],
  ['make again', made, 'Make it again', 'mock'],
  ['keep', made, 'Keep: A share button', 'mock/parts'],
  ['remove', made, 'Remove: A share button', 'mock/parts'],
  ['keep an earlier choice', made, 'Remove: A dark mode', 'mock/parts'],
];

const PARTS = [
  { part: 'Choose a look', id: 'choose-look', cases: LOOK_CASES.map(([n, looks, label, path]) => ({ n, o: { looks }, label, path })) },
  { part: 'Try the mock', id: 'try-mock', cases: MOCK_CASES.map(([n, mock, label, path]) => ({ n, o: { mock }, label, path })) },
];

for (const mode of ['simple', 'advanced'] as const) {
  for (const { part, id, cases } of PARTS) {
    for (const { n, o, label, path } of cases) {
      for (const refuse of [false, true]) {
        test(`${mode}, ${part}, ${n}, ${refuse ? 'refused' : 'saved'}: off while on its way, sent once, on again after`, async (t) => {
          const m = await page(t, mode, o);
          const s = () => section(m, id)!;
          m.server.refuse = refuse;
          assert.equal(saving(s()).length, 0);
          const pressed = button(s(), label);
          await press(pressed);
          allOff(s());
          assert.ok(focused(m) === pressed);
          await press(pressed);
          for (const b of buttons(s()).filter((b) => !stays(b))) await press(b);
          assert.deepEqual(posts(m), [`${BASE}/${path}`]);
          await m.answer();
          assert.equal(saving(s()).length, 0);
          assert.ok(buttons(s()).every((b) => !off(b) && b.attributes['aria-describedby'] === undefined));
          assert.equal(roles(s(), 'alert').length, refuse ? 1 : 0);
        });
      }
    }
  }

  test(`${mode}: cards can be marked and a note typed during the wait, and both are kept`, async (t) => {
    const m = await page(t, mode, { looks: drawn() });
    const s = () => section(m, 'choose-look')!;
    const note = () => find(s(), (n) => n.nodeName === 'TEXTAREA')!;
    const type = (value: string) => act(async () => props(note()).onChange({ target: { value } }));
    await press(button(s(), 'Choose this look: Night'));
    await press(button(s(), 'I like this: Paper'));
    await type('Bigger letters');
    await m.answer();
    assert.equal(button(s(), 'I like this: Paper').attributes['aria-pressed'], 'true');
    assert.equal(props(note()).value, 'Bigger letters');

    // Also a note typed while other screens are being asked for is not wiped by the answer.
    await press(button(s(), 'Draw three others'));
    await type('Bigger letters, less brown');
    await m.answer();
    assert.equal(props(note()).value, 'Bigger letters, less brown');
  });

  test(`${mode}: a refusal stays readable when nothing can be drawn any more`, async (t) => {
    const m = await page(t, mode, { looks: looksOf() });
    const s = () => section(m, 'choose-look')!;
    const reason = mode === 'advanced' ? REFUSAL.tech : REFUSAL.error;
    m.server.refuse = true;
    await press(button(s(), 'Draw three examples'));
    m.server.looks = looksOf({ can_draw: false });
    await m.answer();
    assert.ok(byText(s(), 'h2', 'Choose a look'));
    assert.ok(roles(s(), 'alert')[0]!.textContent.startsWith(reason));
    assert.equal(buttons(s()).filter((b) => !stays(b)).length, 0);

    m.server.looks = looksOf();
    await m.reread();
    assert.equal(roles(s(), 'alert').length, 0);
    assert.ok(button(s(), 'Draw three examples'));

    m.server.looks = looksOf({ can_draw: false });
    await m.reread();
    assert.equal(section(m, 'choose-look'), undefined);
  });
}

test('only the hand-over hook looks whether the pressed button has left the page', () => {
  const read = (p: string) => readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8');
  assert.match(read('lib/hand-over.ts'), /isConnected/);
  for (const part of ['ChooseLook', 'TryMock', 'Promises']) assert.doesNotMatch(read(`screens/setup/${part}.tsx`), /isConnected/);
});
