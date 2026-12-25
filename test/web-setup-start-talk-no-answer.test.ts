// "What do you want to build?": a message, "Take it back" or "Use this summary" that gets no answer ends with a plain
// reason, the buttons work again, what was typed stays and the talk is read again. The test moves the clock.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';
const REFUSAL = { error: 'No computer is connected right now.', tech: 'refused: no machine is ready or running' };
const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const PAIRS = [{ question: QUESTIONS[0]!, answer: 'Me.' }, { question: QUESTIONS[1]!, answer: 'A phone.' }];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'] };
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'none', idea: '', answered: [] as object[], questions: [] as string[], summary: null as object | null, failure: null, cost_usd: 0, ...over });
const ASKED = talkOf({ state: 'questions', idea: IDEA, questions: QUESTIONS });
const WAITING = talkOf({ state: 'waiting', idea: IDEA, answered: PAIRS, wait: { code: 'start_wait_pickup', tech: 'queued_tech', plain: 'The computer picks this up soon.' } });
const DONE = talkOf({ state: 'summary', idea: IDEA, answered: PAIRS, summary: SUMMARY });
const TALK = '/api/projects/p2/start-talk';

const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** The setup page on a clock that stands still once `freeze` is called. Every message is held until the test answers it. */
async function page(t: TestContext, mode: 'simple' | 'advanced', talk: ReturnType<typeof talkOf>) {
  connection.report(true);
  const server = { talk };
  const held: ((answer: unknown) => void)[] = [];
  const hold = () => new Promise<unknown>((end) => { held.push(end); });
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} }], choices: { machines: [] } }));
  m.net.on(`GET ${TALK}`, () => server.talk);
  m.net.on(`POST ${TALK}`, hold);
  m.net.on(`POST ${TALK}/use`, hold);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const tap = async (label: string) => { await press(button(m, label)); await flush(); };
  const respond = async (answer: unknown) => { await act(async () => { held.at(-1)!(answer); }); await flush(); await tick(100); };
  const posts = () => m.net.sent.filter((s) => s.method === 'POST').length;
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path === TALK).length;
  return { m, server, freeze, tick, tap, respond, posts, reads };
}
type Page = Awaited<ReturnType<typeof page>>;

const button = (m: Mounted, label: string) => byText(m.box, 'button', label)!;
const off = (m: Mounted, label: string) => button(m, label).attributes['aria-disabled'] === 'true' || !!props(button(m, label)).disabled;
const ideaBox = (m: Mounted) => find(m.box, (n) => n.nodeName === 'TEXTAREA' && n.attributes['aria-labelledby'] === 'start-talk')!;
const field = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
  return find(m.box, (n) => n.attributes.id === l.attributes.for)!;
};
const type = async (n: Node_, value: string) => { await act(async () => props(n).onChange({ target: { value }, currentTarget: n })); };

interface Case {
  name: string; talk: ReturnType<typeof talkOf>; label: string;
  before?: (p: Page) => Promise<void>;
  kept: (p: Page) => void;
  /** What the server holds when the message did arrive, and what the page then shows. */
  arrived: ReturnType<typeof talkOf>; shows: (p: Page) => void;
}
const answersKept = (p: Page) => { for (const x of PAIRS) assert.equal(props(field(p.m, x.question)).value, x.answer); };
const CASES: Case[] = [
  {
    name: 'Ask me questions', talk: talkOf(), label: 'Ask me questions',
    before: (p) => type(ideaBox(p.m), IDEA),
    kept: (p) => assert.equal(props(ideaBox(p.m)).value, IDEA),
    arrived: talkOf({ state: 'thinking', idea: IDEA }), shows: (p) => assert.match(p.m.view(), /Thinking of questions/),
  },
  {
    name: 'Send answers', talk: ASKED, label: 'Send answers',
    before: async (p) => { for (const x of PAIRS) await type(field(p.m, x.question), x.answer); },
    kept: answersKept,
    arrived: WAITING, shows: (p) => { assert.match(p.m.view(), /Thinking about your answers/); assert.ok(!button(p.m, 'Send answers')); },
  },
  {
    name: 'Take it back', talk: WAITING, label: 'Take it back',
    kept: (p) => assert.equal(props(ideaBox(p.m)).value, IDEA),
    arrived: ASKED, shows: (p) => { answersKept(p); assert.ok(!button(p.m, 'Take it back')); },
  },
  {
    name: 'Use this summary', talk: DONE, label: 'Use this summary',
    kept: (p) => assert.equal(props(ideaBox(p.m)).value, IDEA),
    arrived: talkOf({ ...DONE, summary: { ...SUMMARY, name: 'Recipe box, in use' } }), shows: (p) => assert.match(p.m.view(), /Recipe box, in use/),
  },
];

async function start(t: TestContext, mode: 'simple' | 'advanced', c: Case) {
  const p = await page(t, mode, c.talk);
  await c.before?.(p);
  p.freeze();
  await p.tap(c.label);
  return p;
}

for (const mode of ['simple', 'advanced'] as const) {
  const said = mode === 'simple' ? PLAIN : TECH;
  for (const c of CASES) {
    test(`${mode}, ${c.name} without an answer: the sentence, one new read, and the button works again`, async (t) => {
      const p = await start(t, mode, c);
      const reads = p.reads();
      await p.tick(SEND_LIMIT_MS - 1);
      assert.ok(!p.m.view().includes(said));
      await p.tick(1);
      await p.tick(100);
      assert.ok(p.m.view().includes(said));
      assert.doesNotMatch(p.m.view(), /Sending…/);
      assert.equal(p.reads(), reads + 1);
      c.kept(p);
      assert.ok(!off(p.m, c.label));
      await p.tap(c.label);
      assert.equal(p.posts(), 2);
    });

    test(`${mode}, ${c.name} that did arrive: the page shows what the server has`, async (t) => {
      const p = await start(t, mode, c);
      p.server.talk = c.arrived;
      await p.tick(SEND_LIMIT_MS);
      await p.tick(100);
      c.shows(p);
    });

    test(`${mode}, ${c.name}: a refusal says its own reason`, async (t) => {
      const p = await start(t, mode, c);
      await p.respond(json(409, REFUSAL));
      assert.ok(p.m.view().includes(mode === 'simple' ? REFUSAL.error : REFUSAL.tech));
      assert.ok(!p.m.view().includes(said));
    });
  }
}

test('answers that did arrive: the sentence goes when the wait for the reply ends', async (t) => {
  const p = await start(t, 'simple', CASES[1]!);
  p.server.talk = WAITING;
  await p.tick(SEND_LIMIT_MS);
  await p.tick(100);
  assert.ok(p.m.view().includes(PLAIN));
  p.server.talk = DONE;
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale('loops'));
  await flush();
  assert.match(p.m.view(), /Recipe box/);
  assert.ok(!p.m.view().includes(PLAIN));
});
