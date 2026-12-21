// The Ask box on Now with its input: three buttons, typed questions and ideas. An idea is sent once and Undo brings the
// words back; a question that is not known sends nothing and still offers "Add it as an idea".
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, filled, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { AskAnswer } from '../shared/ask.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { IDEA_SAVED } = await import('../web/src/app/IdeaPanel.tsx');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const board: NowAnswer = {
  projects: 1, since: 0,
  cards: [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') }],
  red: [], moves: [],
  figures: { atWork: 0, engineers: 2, idle: w('none', 'None.'), tests: { count: 0, cause: w('-', '-') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 0 },
};
const task = (id: string, title: string, o: object = {}) => ({ id, title, projectName: 'Notch', at: 1, ...o });
const ANSWERS: Record<string, AskAnswer> = {
  waiting: { q: 'waiting', lead: w('1 task waiting', '1 task is waiting.'), groups: [{ text: w('waiting to start', 'Waiting for its turn.'), projectName: 'Notch', count: 1, taskCount: 1, tasks: [task('N-1', 'Now playing')] }] },
  merged: { q: 'merged', lead: w('2 merged today', '2 tasks were merged today.'), groups: [{ text: w('merged', 'Merged today.'), projectName: 'Notch', count: 2, taskCount: 2, tasks: [task('N-5', 'Faster board'), task('N-4', 'Dark mode')] }] },
  failed: { q: 'failed', lead: w('3 tries failed · 2 tasks · 1 merged since', '3 tries failed on 2 tasks today. 1 of them has merged since.'), groups: [{ text: w('checks_failed', 'Tests'), projectName: null, count: 3, taskCount: 2, tasks: [task('N-7', 'Slow export', { mergedSince: true }), task('N-8', 'Login page')] }] },
};
const recorded = (status: number, body: unknown, changeId: string) => new Response(JSON.stringify(body), { status, headers: { 'x-change-id': changeId } });

async function now(t: TestContext, o: { mode?: Mode; saved?: Record<string, string>; ask?: (q: string) => Response | object } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(Fragment, null, createElement(NowScreen), createElement(ToastHost)) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }), { saved: o.saved });
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  for (const q of ['waiting', 'merged', 'failed']) m.net.on(`GET /api/ask?q=${q}&since=${midnight()}`, () => o.ask ? o.ask(q) : ANSWERS[q]);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  const input = () => find(m.box, (n) => n.nodeName === 'INPUT') as Node_;
  const button = (label: string) => byText(m.box, 'button', label);
  const type = (value: string) => act(async () => { props(input()).onChange({ target: { value }, currentTarget: input() }); });
  const form = () => find(m.box, (n) => n.nodeName === 'FORM')!;
  /** Enter, without waiting for the answer. */
  const enter = () => act(async () => { props(form()).onSubmit({ preventDefault() {} }); });
  const submit = async () => { await enter(); await m.settle(); };
  const asks = () => m.net.sent.filter((s) => s.path.startsWith('/api/ask')).map((s) => s.path.match(/q=(\w+)/)![1]);
  const ideas = () => m.net.sent.filter((s) => s.path === '/api/ideas');
  const status = () => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'status').map((n) => n.textContent);
  return { ...m, input, form, button, type, enter, submit, asks, ideas, status };
}

test('the input has its real label, a plain Send and the three plain buttons; none is filled', async (t) => {
  const m = await now(t);
  const label = find(m.box, (n) => n.nodeName === 'LABEL')!;
  assert.equal(label.textContent, 'Ask, or add an idea…');
  assert.equal(props(label).htmlFor, props(m.input()).id);
  for (const b of ['Send', 'Why is it waiting?', 'Merged today', 'Failed today']) assert.ok(m.button(b), b);
  assert.equal(filled(m.box).length, 0, 'no filled button here');
  assert.equal(m.asks().length, 0, 'nothing is asked until asked');
});

test('each button shows its own answer in the panel', async (t) => {
  const m = await now(t);
  await press(m.button('Merged today')); await m.settle();
  assert.match(m.status()[0], /^2 tasks were merged today\./);
  assert.match(m.status()[0], /Faster board/);
  await press(m.button('Failed today')); await m.settle();
  assert.match(m.status().join(' '), /3 tries failed on 2 tasks today\. 1 of them has merged since\./);
  assert.doesNotMatch(m.view(), /2 tasks were merged today/, 'one answer at a time');
  const v = m.status()[0];
  assert.match(v, /3 tries on 2 tasks: Tests/);
  assert.match(v, /Slow export · merged since/); assert.match(v, /Login page/);
  assert.deepEqual(m.asks(), ['merged', 'failed']);
  await press(m.button('Why is it waiting?')); await m.settle();
  assert.match(m.status().join(' '), /1 task is waiting\./);
  assert.deepEqual(m.asks().slice(-1), ['waiting']);
});

test('Simple shows no ids; Advanced shows the ids and the technical wording', async (t) => {
  const s = await now(t);
  await press(s.button('Failed today')); await s.settle();
  assert.doesNotMatch(s.view(), /\bN-\d+\b/);
  assert.ok(!s.view().includes('checks_failed'));
  const a = await now(t, { mode: 'advanced' });
  await press(a.button('Failed today')); await a.settle();
  assert.match(a.view(), /N-7 · Slow export/);
  assert.match(a.view(), /checks_failed/);
  assert.match(a.view(), /3 tries failed · 2 tasks · 1 merged since/);
});

test('a typed question is answered, the text stays and "Add it as an idea" is offered', async (t) => {
  const m = await now(t);
  await m.type('what failed overnight?'); await m.submit();
  assert.deepEqual(m.asks(), ['failed']);
  assert.match(m.status().join(' '), /3 tries failed on 2 tasks/);
  assert.equal(props(m.input()).value, 'what failed overnight?');
  assert.ok(m.button('Add it as an idea'));
  assert.equal(m.ideas().length, 0);
  await m.type('why has nothing merged'); await m.submit();
  assert.deepEqual(m.asks(), ['failed', 'waiting'], 'a "why" question about merging is about waiting');
  assert.ok(m.button('Add it as an idea'));
  await m.type('merged today.'); await m.submit();
  assert.deepEqual(m.asks().slice(-1), ['merged']);
});

test('an unknown question sends nothing and keeps the text until "Add it as an idea" is pressed', async (t) => {
  const m = await now(t);
  m.net.on('POST /api/ideas', () => recorded(201, { id: 'i1' }, 'c1'));
  await m.type('What does the loop cost?'); await m.submit();
  assert.equal(m.asks().length, 0); assert.equal(m.ideas().length, 0);
  assert.ok(m.status().includes('VibMngr can answer these three questions so far.'));
  assert.equal(props(m.input()).value, 'What does the loop cost?');
  await press(m.button('Add it as an idea')); await m.settle();
  assert.deepEqual(m.ideas().map((s) => s.body), [{ text: 'What does the loop cost?' }]);
  assert.equal(props(m.input()).value, '');
  assert.equal(m.button('Add it as an idea'), undefined);
});

test('an idea is sent once with no project, even when sent twice; it says it is saved, empties the input, and Undo brings the text back', async (t) => {
  const m = await now(t);
  m.net.on('POST /api/ideas', async () => { await new Promise((r) => setTimeout(r, 20)); return recorded(201, { id: 'i1' }, 'c-idea'); });
  m.net.on('POST /api/undo/c-idea', () => ({ ok: true, changeId: 'c-undo' }));
  await m.type('Show a message when a login failed');
  await act(async () => { props(m.form()).onSubmit({ preventDefault() {} }); props(m.form()).onSubmit({ preventDefault() {} }); });
  await m.settle();
  assert.deepEqual(m.ideas().map((s) => s.body), [{ text: 'Show a message when a login failed' }]);
  assert.equal(m.asks().length, 0);
  assert.ok(m.status().includes(IDEA_SAVED));
  assert.equal(props(m.input()).value, '');
  await press(m.button('Undo')); await m.settle();
  assert.ok(m.net.sent.some((s) => s.path === '/api/undo/c-idea'));
  assert.equal(props(m.input()).value, 'Show a message when a login failed');
  assert.ok(!m.status().includes(IDEA_SAVED));
});

/** POST /api/ideas that answers only when told to, one answer per press. */
function pendingIdeas(m: { net: { on(key: string, answer: () => Promise<Response>): void }; settle: () => Promise<void> }) {
  const waiting: ((r: Response) => void)[] = [];
  m.net.on('POST /api/ideas', () => new Promise<Response>((r) => { waiting.push(r); }));
  return async (r: Response) => { await act(async () => { waiting.shift()!(r); }); await m.settle(); };
}

test('while an idea is being sent the input is read-only and says "Sending…"; a second Enter sends nothing and shows one "Saved"', async (t) => {
  const m = await now(t);
  const reply = pendingIdeas(m);
  await m.type('Add dark mode');
  m.input().focus();
  await m.enter();
  assert.equal(props(m.input()).readOnly, true);
  assert.ok(!props(m.input()).disabled, 'not disabled, so the keyboard stays in it');
  assert.ok((globalThis as any).document.activeElement === m.input(), 'the keyboard is still in the input');
  assert.match(m.form().textContent, /SendSending…$/, 'said next to Send');
  assert.equal(props(m.input()).value, 'Add dark mode');
  await m.enter();
  assert.equal(m.ideas().length, 1);
  assert.ok(!m.status().includes(IDEA_SAVED), 'nothing is saved yet');
  await reply(recorded(201, { id: 'i1' }, 'c1'));
  assert.equal(m.ideas().length, 1, 'one POST for two presses');
  assert.equal(m.status().filter((x) => x === IDEA_SAVED).length, 1);
  assert.equal(props(m.input()).value, '');
  assert.equal(props(m.input()).readOnly, false);
  assert.doesNotMatch(m.view(), /Sending…/);
  await m.enter();
  assert.equal(m.ideas().length, 1, 'the emptied input sends nothing');
});

test('words that reach the input while an idea is being sent are still there after it, and do not look saved', async (t) => {
  const m = await now(t);
  const reply = pendingIdeas(m);
  await m.type('Add dark mode'); await m.enter();
  await m.type('Faster search'); await m.enter();
  assert.deepEqual(m.ideas().map((s) => s.body), [{ text: 'Add dark mode' }]);
  await reply(recorded(201, { id: 'i1' }, 'c1'));
  assert.equal(props(m.input()).value, 'Faster search');
  assert.ok(!m.status().includes(IDEA_SAVED), 'the words on screen were not sent');
  assert.equal(m.button('Undo'), undefined);
  // They can be sent now, and that is what is saved.
  await m.enter();
  await reply(recorded(201, { id: 'i2' }, 'c2'));
  assert.deepEqual(m.ideas().map((s) => s.body), [{ text: 'Add dark mode' }, { text: 'Faster search' }]);
  assert.ok(m.status().includes(IDEA_SAVED));
  assert.equal(props(m.input()).value, '');
});

test('a refusal after a wait keeps the words and lets the owner change them', async (t) => {
  const m = await now(t);
  const reply = pendingIdeas(m);
  await m.type('Add dark mode'); await m.enter();
  await reply(json(400, { error: 'Write the idea in a few words first.' }));
  assert.equal(props(m.input()).value, 'Add dark mode');
  assert.equal(props(m.input()).readOnly, false);
  assert.match(m.form().textContent, /Write the idea in a few words first\./);
  assert.doesNotMatch(m.view(), /Sending…/);
});

test('"Add it as an idea" hands the keyboard to the input, and Advanced has its own words for sending', async (t) => {
  const m = await now(t, { mode: 'advanced' });
  const reply = pendingIdeas(m);
  await m.type('What does the loop cost?'); await m.submit();
  await press(m.button('Add it as an idea'));
  assert.match(m.form().textContent, /sending the idea$/);
  await reply(recorded(201, { id: 'i1' }, 'c1'));
  assert.equal(m.button('Add it as an idea'), undefined);
  assert.ok((globalThis as any).document.activeElement === m.input(), 'the button is gone and the keyboard is in the input');
});

test('a refused idea shows the server\'s words at the input and keeps the text; empty text sends nothing', async (t) => {
  const m = await now(t);
  m.net.on('POST /api/ideas', () => json(400, { error: 'Write the idea in a few words first.' }));
  await m.type('   '); await m.submit();
  assert.equal(m.ideas().length, 0);
  await m.type('Add dark mode'); await m.submit();
  assert.equal(m.ideas().length, 1);
  assert.match(m.view(), /Write the idea in a few words first\./);
  assert.equal(props(m.input()).value, 'Add dark mode');
  assert.ok(!m.status().includes(IDEA_SAVED));
});

test('a failed read says why and leaves the board on screen; a new answer is a button away', async (t) => {
  let fail = true;
  const m = await now(t, { ask: (q) => fail ? json(500, { error: 'VibMngr could not read what failed. Try again in a moment.' }) : ANSWERS[q] });
  await press(m.button('Failed today')); await m.settle();
  assert.match(m.view(), /VibMngr could not read what failed\./);
  assert.match(m.view(), /Now playing/); assert.match(m.view(), /Ready 1/);
  fail = false;
  await press(m.button('Try again')); await m.settle();
  assert.match(m.status().join(' '), /3 tries failed/);
});

test('Close removes the answer; every target is a real button at least 44 px, with token colours', async (t) => {
  const m = await now(t);
  await press(m.button('Merged today')); await m.settle();
  await press(m.button('Close')); await m.settle();
  assert.equal(m.status().length, 0);
  await m.type('what is broken?'); await m.submit();
  for (const b of (m.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && ['Send', 'Merged today', 'Failed today', 'Add it as an idea', 'Close'].includes(n.textContent))) {
    assert.ok(props(b).className.includes('min-h-target'), `${b.textContent} is at least 44 px`);
    assert.ok(!/#[0-9a-f]{3,6}\b|rgb\(/i.test(props(b).className));
  }
});

test('E-ink: the failed answer pages its titles', async (t) => {
  const many = { ...ANSWERS.failed, groups: [{ ...ANSWERS.failed.groups[0], count: 12, taskCount: 12, tasks: Array.from({ length: 12 }, (_, i) => task(`N-${i + 1}`, `Failing task ${i + 1}`)) }] };
  const m = await now(t, { saved: { 'vibmngr-appearance': 'eink' }, ask: () => many });
  await press(m.button('Failed today')); await m.settle();
  assert.match(m.view(), /Page 1 of 3/);
  assert.ok(m.button('Next page'));
});
