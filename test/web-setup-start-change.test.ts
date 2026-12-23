// "Your answers so far" on "What do you want to build?": every answered question with its answer and "Change", one request
// for a change, what is half typed stays, a refusal keeps it, and "Take it back" shows the old answer again.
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

const [WHO, WHERE, SHARE, COST] = ['Who uses it?', 'On what do they use it?', 'Can they share a recipe?', 'Is it free?'];
const PAIRS = [{ question: WHO, answer: '<b>Me</b>' }, { question: WHERE, answer: 'Decide for me', decide: true }];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'none', idea: 'Recipes', answered: [] as object[], questions: [] as string[], summary: null, failure: null, cost_usd: 0, ...over });
const OPEN = talkOf({ state: 'questions', answered: PAIRS, questions: [SHARE, COST] });
const DONE = talkOf({ state: 'summary', answered: PAIRS, summary: SUMMARY });
const REFUSAL = { error: 'Your last message is still being answered.', tech: 'start talk refused: a round is queued' };

/** The page on a draft with this talk. The stub replaces an answer as the server does; `refuse` refuses every message. */
async function page(t: TestContext, talk: ReturnType<typeof talkOf>) {
  const server = { talk, before: talk, refuse: false };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => server.talk);
  m.net.on('POST /api/projects/p2/start-talk', (b) => {
    if (server.refuse) return json(409, REFUSAL);
    if (b.stop) return (server.talk = server.before);
    server.before = server.talk;
    const { question, answer } = b.change;
    const now = typeof answer === 'string' ? { question, answer } : { question, answer: 'Decide for me', decide: true };
    server.talk = talkOf({ state: 'waiting', answered: PAIRS.map((a) => (a.question === question ? now : a)) });
    return server.talk;
  });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const becomes = async (next: ReturnType<typeof talkOf>) => {
    server.talk = next;
    await act(async () => markStale('loops'));
    await m.settle();
  };
  return Object.assign(m, { server, becomes });
}

const named = (m: Mounted, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
const line = (m: Mounted, question: string) => find(m.box, (n) => n.nodeName === 'LI' && n.textContent.includes(question))!;
const field = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
  assert.ok(l, `no field named "${label}"`);
  return find(m.box, (n) => n.attributes.id === l.attributes.for)!;
};
const type = async (n: Node_, value: string) => { await act(async () => props(n).onChange({ target: { value }, currentTarget: n })); };
const click = async (m: Mounted, label: string) => { await press(byText(m.box, 'button', label)); await m.settle(); };
const open = async (m: Mounted, question: string) => { await press(named(m, `Change: ${question}`)); await m.settle(); };
const off = (n: Node_ | undefined) => 'disabled' in n!.attributes;
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/start-talk')).map((s) => s.body);

test('every answered question shows its answer as text, with Change; no list before the first answer', async (t) => {
  const m = await page(t, talkOf({ state: 'questions', questions: [WHO] }));
  assert.ok(!byText(m.box, 'h3', 'Your answers so far'));
  for (const talk of [OPEN, DONE, talkOf({ state: 'failed', answered: PAIRS, failure: { tech: 'a', plain: 'b' } })]) {
    await m.becomes(talk);
    assert.ok(byText(m.box, 'h3', 'Your answers so far'));
    assert.ok(line(m, WHO).textContent.includes('<b>Me</b>'));
    assert.ok(line(m, WHERE).textContent.includes('You left this to the app.'));
    for (const q of [WHO, WHERE]) {
      assert.ok(!off(named(m, `Change: ${q}`)), `${q} ${String(talk.state)}`);
      assert.match(named(m, `Change: ${q}`)!.attributes.class, /min-h-target/);
    }
    assert.ok(!named(m, `Change: ${SHARE}`), 'an open question has no Change');
  }
});

test('a change opens with the old answer and the keyboard, and is one request', async (t) => {
  const m = await page(t, DONE);
  await open(m, WHO);
  assert.equal(props(field(m, WHO)).value, '<b>Me</b>');
  assert.ok(focused(m) === field(m, WHO), 'the box has the keyboard');
  assert.ok(off(byText(m.box, 'button', 'Send the change')));
  assert.match(line(m, WHO).textContent, /Change the answer first\./);
  await type(field(m, WHO), ' ');
  assert.match(line(m, WHO).textContent, /Type an answer first\./);
  await type(field(m, WHO), 'My street.');
  await act(async () => { const b = byText(m.box, 'button', 'Send the change')!; props(b).onClick(); props(b).onClick(); });
  await m.settle();
  assert.deepEqual(posts(m), [{ change: { question: WHO, answer: 'My street.' } }]);
  assert.ok(line(m, WHO).textContent.includes('My street.'));
  assert.ok(!byText(m.box, 'button', 'Send the change'), 'the box is closed');
  for (const q of [WHO, WHERE]) assert.ok(off(named(m, `Change: ${q}`)), 'nothing can be changed while a round waits');
  assert.match(m.view(), /Wait for the reply before you change an answer\./);
  assert.equal(dialogs(m.box).length, 0);
  await m.becomes(talkOf({ ...DONE, summary: { ...SUMMARY, name: 'Street recipes' } }));
  assert.ok(focused(m) === byText(m.box, 'h3', 'Street recipes'), 'the new summary has the keyboard');
});

test('an answer can be left to the app, and one left to the app can be typed', async (t) => {
  const m = await page(t, DONE);
  await open(m, WHO);
  await press(named(m, `Decide for me: ${WHO}`));
  await click(m, 'Send the change');
  await m.becomes(DONE);
  await open(m, WHERE);
  assert.equal(props(field(m, WHERE)).value, '');
  assert.match(line(m, WHERE).textContent, /Change the answer first\./);
  await type(field(m, WHERE), 'A phone.');
  await click(m, 'Send the change');
  assert.deepEqual(posts(m), [{ change: { question: WHO, answer: { decide: true } } }, { change: { question: WHERE, answer: 'A phone.' } }]);
});

test('Keep the old answer closes the box, sends nothing and gives the keyboard back', async (t) => {
  const m = await page(t, DONE);
  await open(m, WHO);
  await type(field(m, WHO), 'My street.');
  await click(m, 'Keep the old answer');
  assert.ok(line(m, WHO).textContent.includes('<b>Me</b>'));
  assert.ok(focused(m) === named(m, `Change: ${WHO}`), 'Change has the keyboard');
  assert.deepEqual(posts(m), []);
});

test('half-typed answers to the open questions stay through a change, a reply and Take it back', async (t) => {
  const m = await page(t, OPEN);
  await type(field(m, SHARE), 'Only with fam');
  await open(m, WHO);
  await type(field(m, WHO), 'My street.');
  assert.equal(props(field(m, SHARE)).value, 'Only with fam');
  await click(m, 'Send the change');
  await click(m, 'Take it back');
  assert.equal(props(field(m, SHARE)).value, 'Only with fam');
  assert.equal(props(field(m, COST)).value, '');
  await open(m, WHO);
  await type(field(m, WHO), 'My street.');
  await click(m, 'Send the change');
  await m.becomes(talkOf({ ...OPEN, questions: [SHARE] }));
  assert.equal(props(field(m, SHARE)).value, 'Only with fam');
});

for (const [name, talk] of [['open questions', OPEN], ['a summary', DONE]] as const) {
  test(`Take it back over ${name} shows the old answer, and its Change has the keyboard`, async (t) => {
    const m = await page(t, talk);
    await open(m, WHERE);
    await type(field(m, WHERE), 'A phone.');
    await click(m, 'Send the change');
    assert.ok(line(m, WHERE).textContent.includes('A phone.'));
    await click(m, 'Take it back');
    assert.deepEqual(posts(m)[1], { stop: true });
    assert.ok(line(m, WHERE).textContent.includes('You left this to the app.'));
    assert.ok(focused(m) === named(m, `Change: ${WHERE}`), 'Change has the keyboard');
  });
}

test('a refused change says why and keeps what was typed', async (t) => {
  const m = await page(t, DONE);
  m.server.refuse = true;
  await open(m, WHO);
  await type(field(m, WHO), 'My street.');
  await click(m, 'Send the change');
  assert.ok(find(m.box, (n) => n.attributes.role === 'alert')!.textContent.startsWith(REFUSAL.error));
  assert.equal(props(field(m, WHO)).value, 'My street.');
  assert.ok(byText(m.box, 'h3', SUMMARY.name), 'the summary stays');
});
