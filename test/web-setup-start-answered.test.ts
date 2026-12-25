// What was asked and answered in "What do you want to build?" stays on the page: in a later round, while a round waits or
// is thought about, after a failure, and under the summary between the first steps and "What we assumed".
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

const TITLE = 'Your answers so far';
const LEFT = 'You left this to the app.';
const ASSUMED = 'What we assumed';
const [WHO, WHERE, SHARE] = ['Who uses it?', 'On what do they use it?', 'Can they share a recipe?'];
const PAIRS = [{ question: WHO, answer: '<b>Me</b>\nand my sister' }, { question: WHERE, answer: 'Decide for me', decide: true }];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], assumptions: ['Only you use it.'], stage: 'prototype' };
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'none', idea: 'Recipes', answered: [] as object[], questions: [] as string[], summary: null as object | null, failure: null as object | null, cost_usd: 0, ...over });

const STATES: [string, Record<string, unknown>][] = [
  ['a later round', { state: 'questions', questions: [SHARE] }],
  ['a waiting round', { state: 'waiting' }],
  ['a round being thought about', { state: 'thinking' }],
  ['a failure', { state: 'failed', failure: { tech: 'The job failed.', plain: 'No answer came.' } }],
  ['a summary', { state: 'summary', summary: SUMMARY }],
  ['a summary with nothing assumed', { state: 'summary', summary: { ...SUMMARY, assumptions: [] } }],
];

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

const all = (m: Mounted) => m.box.all() as Node_[];
const titles = (m: Mounted) => all(m).filter((n) => n.nodeName === 'H3' && n.textContent === TITLE);
const times = (m: Mounted, words: string) => m.box.textContent.split(words).length - 1;
const inOrder = (m: Mounted, words: string[]) => {
  const text = m.box.textContent;
  const at = words.map((w) => text.indexOf(w));
  assert.ok(at.every((place, i) => place >= 0 && (i === 0 || place > at[i - 1])), `${JSON.stringify(words)} ${JSON.stringify(at)}`);
};
const field = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label);
  return l && find(m.box, (n) => n.attributes.id === l.attributes.for);
};

for (const [name, talk] of STATES) {
  test(`with no answers nothing of the list is drawn over ${name}`, async (t) => {
    const m = await page(t, talk);
    assert.equal(titles(m).length, 0);
    assert.ok(!m.box.textContent.includes(LEFT));
    assert.ok(!all(m).some((n) => n.attributes['aria-label']?.startsWith('Change: ')));
  });

  test(`over ${name} each answer stands once, in the order it was asked`, async (t) => {
    const m = await page(t, { ...talk, answered: PAIRS });
    assert.equal(titles(m).length, 1);
    for (const words of [WHO, WHERE, '<b>Me</b>\nand my sister', LEFT]) assert.equal(times(m, words), 1, words);
    inOrder(m, [TITLE, WHO, '<b>Me</b>', WHERE, LEFT]);
    assert.ok(!all(m).some((n) => n.nodeName === 'B'), 'an answer is text, never markup');
    const answer = find(m.box, (n) => n.nodeName === 'P' && n.textContent === PAIRS[0].answer)!;
    assert.match(answer.attributes.class, /whitespace-pre-wrap/);
  });
}

test('in a later round the earlier questions are no fields and stand above the new one', async (t) => {
  const m = await page(t, { state: 'questions', questions: [SHARE], answered: PAIRS });
  assert.ok(!field(m, WHO) && !field(m, WHERE));
  assert.ok(field(m, SHARE));
  inOrder(m, [TITLE, WHO, WHERE, SHARE]);
});

test('a waiting or thinking round has the answers under its status line, a failure has them above it', async (t) => {
  const m = await page(t, { state: 'waiting', answered: PAIRS });
  inOrder(m, ['Thinking about your answers', TITLE, WHO]);
  await m.becomes({ state: 'thinking', answered: PAIRS });
  inOrder(m, ['Thinking about your answers', 'A computer is thinking', TITLE, WHO]);
  await m.becomes({ state: 'failed', answered: PAIRS, failure: { tech: 'The job failed.', plain: 'No answer came.' } });
  inOrder(m, [TITLE, WHO, 'No answer came.']);
});

for (const assumptions of [SUMMARY.assumptions, []]) {
  test(`under the summary the answers follow the first steps${assumptions.length ? ' and come before what was assumed' : ', with nothing assumed'}`, async (t) => {
    const m = await page(t, { state: 'summary', answered: PAIRS, summary: { ...SUMMARY, assumptions } });
    inOrder(m, [SUMMARY.name, SUMMARY.first_steps[0], TITLE, WHO, WHERE, ...(assumptions.length ? [ASSUMED, assumptions[0]] : []), 'Use this summary']);
  });
}

test('an answer typed as "Decide for me" is shown as typed', async (t) => {
  const m = await page(t, { state: 'summary', summary: SUMMARY, answered: [{ question: WHO, answer: 'Decide for me' }] });
  assert.ok(find(m.box, (n) => n.nodeName === 'P' && n.textContent === 'Decide for me'));
  assert.ok(!m.box.textContent.includes(LEFT));
});

test('a round that is taken back shows its answers in the fields only', async (t) => {
  const m = await page(t, { state: 'waiting', answered: PAIRS });
  m.net.on('POST /api/projects/p2/start-talk', () => (m.server.talk = talkOf({ state: 'questions', questions: [WHO, WHERE] })));
  await press(byText(m.box, 'button', 'Take it back'));
  await m.settle();
  assert.equal(titles(m).length, 0);
  assert.equal(props(field(m, WHO)!).value, PAIRS[0].answer);
  assert.equal(times(m, LEFT), 0);
});

test('when a summary that was waited for arrives, the keyboard goes to its heading', async (t) => {
  const m = await page(t, { state: 'thinking', answered: PAIRS });
  await m.becomes({ state: 'summary', answered: PAIRS, summary: SUMMARY });
  assert.ok((m.box.ownerDocument as any).activeElement === byText(m.box, 'h3', SUMMARY.name));
});

test('a change half typed under the summary stays when the summary is replaced by questions', async (t) => {
  const m = await page(t, { state: 'summary', answered: PAIRS, summary: SUMMARY });
  await press(find(m.box, (n) => n.attributes['aria-label'] === `Change: ${WHO}`));
  await m.settle();
  await act(async () => props(field(m, WHO)!).onChange({ target: { value: 'My street.' } }));
  await m.becomes({ state: 'questions', answered: PAIRS, questions: [SHARE] });
  assert.equal(props(field(m, WHO)!).value, 'My street.');
});
