// While a round waits or runs, the status line speaks of the answers once some were sent, and of questions before that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const PAIRS = [{ question: 'Who uses it?', answer: 'Me' }, { question: 'On what do they use it?', answer: 'Decide for me', decide: true }];
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'none', idea: 'Recipes', answered: [] as object[], questions: [] as string[], summary: null, failure: null, cost_usd: 0, ...over });
const waitOf = (code: string) => ({ code, tech: `Why: ${code}.`, plain: `Why in plain words: ${code}.` });

/** The page on a draft that was left with this talk. */
async function page(t: TestContext, talk: Record<string, unknown>) {
  const server = { talk: talkOf(talk) };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => server.talk);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const becomes = async (next: Record<string, unknown>) => {
    server.talk = talkOf(next);
    await act(async () => markStale('loops'));
    await m.settle();
  };
  return Object.assign(m, { server, becomes });
}

const section = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'start-talk')!;

/** The one status line of the section says `line`, with `cause` under it. */
const status = (m: Mounted, line: string, cause?: string) => {
  const found = (section(m).all() as Node_[]).filter((n) => n.attributes.role === 'status');
  assert.equal(found.length, 1);
  assert.equal(found[0].textContent.startsWith(line), true, found[0].textContent);
  if (cause) assert.ok(found[0].textContent.indexOf(cause) >= line.length, found[0].textContent);
  else assert.equal(found[0].textContent, line);
};

const ROUNDS = [
  { who: 'with answers', answered: PAIRS, free: 'Thinking about your answers', held: 'Your answers are waiting to be read', never: 'Thinking of questions' },
  { who: 'without answers', answered: [], free: 'Thinking of questions', held: 'Your idea is waiting to be asked', never: 'your answers' },
];

for (const { who, answered, free, held, never } of ROUNDS) {
  test(`a waiting and a thinking round ${who} say '${free}'`, async (t) => {
    const m = await page(t, { state: 'waiting', answered });
    status(m, free);
    assert.ok(!m.box.textContent.includes(never));
    await m.becomes({ state: 'thinking', answered });
    status(m, free);
    assert.ok(!m.box.textContent.includes(never));
  });

  test(`a round ${who} that no computer can take says '${held}' with the cause under it`, async (t) => {
    const m = await page(t, { state: 'waiting', answered, wait: waitOf('start_wait_machine') });
    status(m, held, 'Why in plain words: start_wait_machine.');
    await m.becomes({ state: 'waiting', answered, wait: waitOf('start_wait_slots') });
    status(m, held, 'Why in plain words: start_wait_slots.');
    await m.becomes({ state: 'waiting', answered, wait: waitOf('start_wait_pickup') });
    status(m, free, 'Why in plain words: start_wait_pickup.');
  });
}

test('a round taken back to no answers and sent again with a new idea speaks of questions again', async (t) => {
  const m = await page(t, { state: 'waiting', answered: PAIRS });
  status(m, 'Thinking about your answers');
  m.net.on('POST /api/projects/p2/start-talk', () => (m.server.talk = talkOf({ state: 'questions', questions: PAIRS.map((p) => p.question) })));
  await press(byText(m.box, 'button', 'Take it back'));
  await m.settle();

  m.net.on('POST /api/projects/p2/start-talk', () => (m.server.talk = talkOf({ state: 'waiting', idea: 'A garden diary' })));
  const idea = find(m.box, (n) => n.nodeName === 'TEXTAREA' && n.attributes['aria-labelledby'] === 'start-talk')!;
  await act(async () => props(idea).onChange({ target: { value: 'A garden diary' } }));
  await press(byText(m.box, 'button', 'Ask me questions'));
  await m.settle();
  status(m, 'Thinking of questions');
  assert.ok(!m.box.textContent.includes('Thinking about your answers'));
});
