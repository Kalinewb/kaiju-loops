// "Decide for me" on Add a project: one switch for each question that counts as its answer, and under the summary the
// list of what was assumed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'none', idea: 'A place for my recipes', answered: [], questions: [], summary: null, failure: null, cost_usd: 0, ...over });
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const SAID = 'What we assumed';
const CHOOSES = 'The app will choose, and the summary will say what it chose.';
const WRONG = 'If one is wrong, change your idea above and ask again.';

/** The page on a draft that was left with this talk. */
async function page(t: TestContext, talk: Record<string, unknown>) {
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => talkOf(talk));
  m.net.on('POST /api/projects/p2/start-talk', () => json(200, talkOf({ state: 'waiting' })));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return m;
}
const asking = (t: TestContext) => page(t, { state: 'questions', questions: QUESTIONS });

const all = (m: Mounted) => m.box.all() as Node_[];
const decide = (m: Mounted, q: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === `Decide for me: ${q}`)!;
const send = (m: Mounted) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent === 'Send answers')!;
const field = (m: Mounted, q: string) => {
  const label = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === q)!;
  return find(m.box, (n) => n.attributes.id === label.attributes.for)!;
};
const pressed = (m: Mounted, q: string) => decide(m, q).attributes['aria-pressed'];
const hint = (m: Mounted, q: string) => {
  const note = field(m, q).attributes['aria-describedby'];
  return note && find(m.box, (n) => n.attributes.id === note)!.textContent;
};
const type = async (n: Node_, value: string) => { await act(async () => props(n).onChange({ target: { value }, currentTarget: n })); };
const posted = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET').map((s) => s.body);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;

test('each question has its button, with its own accessible name', async (t) => {
  const m = await asking(t);
  const buttons = all(m).filter((n) => n.nodeName === 'BUTTON' && n.textContent === 'Decide for me');
  assert.deepEqual(buttons.map((b) => b.attributes['aria-label']), QUESTIONS.map((q) => `Decide for me: ${q}`));
  for (const b of buttons) assert.match(props(b).className, /min-h-target/);
});

test('pressing it answers only that question, keeps the keyboard, and sends nothing', async (t) => {
  const m = await asking(t);
  await press(decide(m, QUESTIONS[1]));
  await m.settle();
  assert.equal(props(field(m, QUESTIONS[1])).value, '');
  assert.equal(hint(m, QUESTIONS[1]), CHOOSES);
  assert.equal(hint(m, QUESTIONS[0]), undefined);
  assert.equal(props(field(m, QUESTIONS[0])).value, '');
  assert.equal(pressed(m, QUESTIONS[1]), 'true');
  assert.ok(!('disabled' in decide(m, QUESTIONS[1]).attributes), 'a disabled button would lose the keyboard');
  assert.ok(focused(m) === decide(m, QUESTIONS[1]));
  assert.equal(pressed(m, QUESTIONS[0]), 'false');
  assert.deepEqual(posted(m), []);
});

test('with every question left to the app the answers can be sent, in order', async (t) => {
  const m = await asking(t);
  assert.ok('disabled' in send(m).attributes);
  for (const q of QUESTIONS) await press(decide(m, q));
  assert.ok(!('disabled' in send(m).attributes));
  await press(send(m));
  await m.settle();
  assert.deepEqual(posted(m), [{ answers: [{ decide: true }, { decide: true }] }]);
});

test('typing an answer switches it off', async (t) => {
  const m = await asking(t);
  for (const q of QUESTIONS) await press(decide(m, q));
  await type(field(m, QUESTIONS[0]), 'Me.');
  assert.equal(props(field(m, QUESTIONS[0])).value, 'Me.');
  assert.equal(pressed(m, QUESTIONS[0]), 'false', 'it can be pressed again');
  await press(send(m));
  await m.settle();
  assert.deepEqual(posted(m), [{ answers: ['Me.', { decide: true }] }]);
});

test('switched off again, the question needs an answer and what was typed is back', async (t) => {
  const m = await asking(t);
  await type(field(m, QUESTIONS[0]), 'Me.');
  for (const q of QUESTIONS) await press(decide(m, q));
  assert.equal(props(field(m, QUESTIONS[0])).value, '');
  for (const q of QUESTIONS) await press(decide(m, q));
  assert.equal(pressed(m, QUESTIONS[0]), 'false');
  assert.equal(props(field(m, QUESTIONS[0])).value, 'Me.');
  assert.equal(hint(m, QUESTIONS[0]), undefined);
  assert.ok('disabled' in send(m).attributes, 'the second question has no answer');
});

test('typing the same words is a typed answer, not the choice', async (t) => {
  const m = await asking(t);
  await type(field(m, QUESTIONS[0]), 'Decide for me');
  await press(decide(m, QUESTIONS[1]));
  assert.equal(pressed(m, QUESTIONS[0]), 'false');
  await press(send(m));
  await m.settle();
  assert.deepEqual(posted(m), [{ answers: ['Decide for me', { decide: true }] }]);
});

test('a message taken back brings the choice back as the choice, and the same typed words as text', async (t) => {
  const answered = [{ question: QUESTIONS[0], answer: 'Decide for me', decide: true }, { question: QUESTIONS[1], answer: 'Decide for me' }];
  const m = await page(t, { state: 'waiting', answered });
  m.net.on('POST /api/projects/p2/start-talk', () => {
    // As the real server does: once the message is taken back, reading the talk gives the questions too.
    const taken = talkOf({ state: 'questions', questions: QUESTIONS });
    m.net.on('GET /api/projects/p2/start-talk', () => taken);
    return taken;
  });
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent === 'Take it back')!);
  await m.settle();
  assert.deepEqual(QUESTIONS.map((q) => pressed(m, q)), ['true', 'false']);
  assert.deepEqual(QUESTIONS.map((q) => props(field(m, q)).value), ['', 'Decide for me']);
});

test('an assumption is shown as text, never as markup', async (t) => {
  const line = '<img src=x onerror=alert(1)> **bold**';
  const m = await page(t, { state: 'summary', summary: { ...SUMMARY, assumptions: [line] } });
  assert.ok(find(m.box, (n) => n.nodeName === 'LI' && n.textContent === line));
  assert.ok(!all(m).some((n) => n.nodeName === 'IMG'));
});

test('the assumptions are listed after the first steps', async (t) => {
  const assumptions = ['It is used on a phone.', 'Only you use it.'];
  const m = await page(t, { state: 'summary', summary: { ...SUMMARY, assumptions } });
  const text = m.box.textContent;
  const order = [SUMMARY.first_steps[0], SAID, ...assumptions, WRONG, 'Nothing else was started.'].map((words) => text.indexOf(words));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), JSON.stringify(order));
  assert.deepEqual(all(m).filter((n) => n.nodeName === 'UL' && n.textContent === assumptions.join('')).length, 1);
});

for (const [name, summary] of [['an empty list', { ...SUMMARY, assumptions: [] }], ['no list', SUMMARY]] as const) {
  test(`with ${name} nothing is said about assumptions`, async (t) => {
    const m = await page(t, { state: 'summary', summary });
    assert.match(m.box.textContent, /Add a recipe/);
    assert.ok(!m.box.textContent.includes(SAID));
    assert.ok(!m.box.textContent.includes(WRONG));
  });
}
