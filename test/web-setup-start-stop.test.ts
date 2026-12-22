// "Take it back" on "What do you want to build?": only while a message waits, one request, what was typed returns and has
// the keyboard, a refusal says why, and the heading says "thinking" only when a computer can be.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const PAIRS = [{ question: QUESTIONS[0], answer: 'Me.' }, { question: QUESTIONS[1], answer: 'A phone.' }];
const wait = (code: string) => ({ code, tech: `tech ${code}`, plain: `plain ${code}` });
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0, ...over });
const waiting = (over: Record<string, unknown> = {}) => talkOf({ state: 'waiting', idea: IDEA, wait: wait('start_wait_machine'), ...over });
const ASKED = talkOf({ state: 'questions', idea: IDEA, questions: QUESTIONS });
const REFUSAL = { error: 'This is no longer waiting.', tech: 'start talk stop refused' };

/** The page on a draft. `before` is what a message taken back leaves; `refuse` refuses it, as a computer has the job. */
async function page(t: TestContext, talk: Record<string, unknown>, before: Record<string, unknown> = talkOf()) {
  const server = { talk, before, refuse: false };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => server.talk);
  m.net.on('POST /api/projects/p2/start-talk', (b) => {
    if (b.stop) {
      if (server.refuse) { server.talk = talkOf({ state: 'thinking', idea: IDEA }); return json(409, REFUSAL); }
      return (server.talk = server.before);
    }
    server.before = server.talk;
    server.talk = waiting(b.idea ? { idea: b.idea } : { answered: PAIRS });
    return server.talk;
  });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return Object.assign(m, { server });
}

const button = (m: Mounted, label: string) => byText(m.box, 'button', label);
const ideaBox = (m: Mounted) => find(m.box, (n) => n.nodeName === 'TEXTAREA' && n.attributes['aria-labelledby'] === 'start-talk')!;
const field = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
  return find(m.box, (n) => n.attributes.id === l.attributes.for)!;
};
const type = async (n: Node_, value: string) => { await act(async () => props(n).onChange({ target: { value }, currentTarget: n })); };
const click = async (m: Mounted, label: string) => { await press(button(m, label)); await m.settle(); };
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const stops = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST' && s.body?.stop);

test('the button shows only while a message waits', async (t) => {
  const m = await page(t, talkOf());
  for (const talk of [talkOf(), talkOf({ state: 'thinking', idea: IDEA }), ASKED, talkOf({ state: 'failed', idea: IDEA, failure: REFUSAL })]) {
    m.server.talk = talk;
    await act(async () => markStale('loops'));
    await m.settle();
    assert.ok(!button(m, 'Take it back'), String(talk.state));
  }
  m.server.talk = waiting();
  await act(async () => markStale('loops'));
  await m.settle();
  assert.match(button(m, 'Take it back')!.attributes.class, /min-h-target/);
});

test('the idea comes back to its box, which gets the keyboard, after one request', async (t) => {
  const m = await page(t, waiting());
  await act(async () => { const b = button(m, 'Take it back')!; props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.deepEqual(stops(m).map((s) => s.body), [{ stop: true }]);
  assert.equal(props(ideaBox(m)).value, IDEA);
  assert.ok(focused(m) === ideaBox(m), 'the idea box has the keyboard');
  assert.ok(!button(m, 'Take it back'));
  assert.doesNotMatch(m.view(), /Thinking of questions|waiting to be asked/);
  assert.equal(dialogs(m.box).length, 0);
});

test('a changed idea comes back over the older round, not the older idea', async (t) => {
  const m = await page(t, ASKED);
  await type(ideaBox(m), 'A list of chores');
  await click(m, 'Ask me questions');
  await click(m, 'Take it back');
  assert.equal(props(ideaBox(m)).value, 'A list of chores');
  assert.ok(focused(m) === ideaBox(m), 'the idea box, not the older question');
});

test('the answers come back to their fields and the first question has the keyboard', async (t) => {
  const m = await page(t, ASKED);
  for (const p of PAIRS) await type(field(m, p.question), p.answer);
  await click(m, 'Send answers');
  await click(m, 'Take it back');
  for (const p of PAIRS) assert.equal(props(field(m, p.question)).value, p.answer);
  assert.ok(focused(m) === field(m, QUESTIONS[0]), 'the first question has the keyboard');
});

test('answers sent before the page was opened come back too', async (t) => {
  const m = await page(t, waiting({ answered: PAIRS }), ASKED);
  await click(m, 'Take it back');
  for (const p of PAIRS) assert.equal(props(field(m, p.question)).value, p.answer);
});

test('a refusal gives its plain sentence and reads the talk again', async (t) => {
  const m = await page(t, waiting());
  m.server.refuse = true;
  const reads = () => m.net.sent.filter((s) => s.method === 'GET' && s.path.endsWith('/start-talk')).length;
  const before = reads();
  await click(m, 'Take it back');
  const alert = find(m.box, (n) => n.attributes.role === 'alert')!;
  assert.equal(alert.textContent, `${REFUSAL.error}Show technical detail`);
  assert.ok(focused(m) === alert, 'the refusal has the keyboard');
  assert.ok(reads() > before);
  assert.ok(!button(m, 'Take it back'), 'the talk now shows that a computer has it');
});

for (const [cause, heading] of [
  ['start_wait_machine', 'Your idea is waiting to be asked'], ['start_wait_slots', 'Your idea is waiting to be asked'],
  ['start_wait_pickup', 'Thinking of questions'], [null, 'Thinking of questions'], ['thinking', 'Thinking of questions'],
] as const) {
  test(`the heading for ${cause ?? 'no cause'}`, async (t) => {
    const talk = cause === 'thinking' ? talkOf({ state: 'thinking', idea: IDEA }) : waiting({ wait: cause ? wait(cause) : undefined });
    const m = await page(t, talk);
    const status = find(m.box, (n) => n.attributes.role === 'status' && /Thinking|waiting to be asked/.test(n.textContent))!;
    assert.ok(status.textContent.startsWith(heading), status.textContent);
  });
}
