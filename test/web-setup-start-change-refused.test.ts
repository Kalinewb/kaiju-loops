// A refused "Send the change" says why in the line of the answer it was sent for, and that line has the keyboard. It stays
// until that change is sent again, the old answer is kept or another message is taken. Under a summary, "What we assumed"
// points to "Change" when something was answered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const [WHO, WHERE, SHARE] = ['Who uses it?', 'On what do they use it?', 'Can they share a recipe?'];
const PAIRS = [{ question: WHO, answer: 'Me' }, { question: WHERE, answer: 'A phone' }];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], assumptions: ['It is free.'], stage: 'prototype' };
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'summary', idea: 'Recipes', answered: PAIRS as object[], questions: [] as string[], summary: SUMMARY as object | null, failure: null, cost_usd: 0, ...over });
const DONE = talkOf();
const REFUSAL = { error: 'Your last message is still being answered.', tech: 'start talk refused: a round is queued' };

async function page(t: TestContext, mode: 'simple' | 'advanced', talk: ReturnType<typeof talkOf> = DONE) {
  const server = { talk, refuse: true };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => server.talk);
  m.net.on('POST /api/projects/p2/start-talk', () => (server.refuse ? json(409, REFUSAL) : server.talk));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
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
const click = async (m: Mounted, label: string, inside: Node_ = m.box) => { await press(byText(inside, 'button', label)); await m.settle(); };
const open = async (m: Mounted, question: string) => { await press(named(m, `Change: ${question}`)); await m.settle(); };
const alerts = (inside: Node_) => (inside.all() as Node_[]).filter((n) => n.attributes.role === 'alert');
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;
/** Opens a line, types a new answer and sends it. */
const change = async (m: Mounted, question: string, answer: string) => {
  await open(m, question);
  await type(field(m, question), answer);
  await click(m, 'Send the change', line(m, question));
};

for (const mode of ['simple', 'advanced'] as const) {
  const why = mode === 'simple' ? REFUSAL.error : REFUSAL.tech;
  /** The one reason on the page, which stands in the line of this question. */
  const inLine = (m: Mounted, question: string) => {
    assert.equal(alerts(m.box).length, 1, 'once on the page');
    const [alert] = alerts(line(m, question));
    assert.ok(alert, `in the line of "${question}"`);
    assert.ok(alert.textContent.startsWith(why), alert.textContent);
    return alert;
  };

  test(`${mode}: the reason stands in the answer's line, has the keyboard, and the typed text stays`, async (t) => {
    const m = await page(t, mode);
    await change(m, WHO, 'My street.');
    assert.ok(focused(m) === inLine(m, WHO), 'the reason has the keyboard');
    assert.equal(props(field(m, WHO)).value, 'My street.');
    await type(field(m, WHO), 'My town.');
    inLine(m, WHO);
  });

  test(`${mode}: with two lines open, the second's refusal stands in the second only`, async (t) => {
    const m = await page(t, mode);
    await open(m, WHO);
    await type(field(m, WHO), 'Half typ');
    await change(m, WHERE, 'A tablet.');
    assert.ok(focused(m) === inLine(m, WHERE));
    assert.equal(props(field(m, WHO)).value, 'Half typ');
  });

  test(`${mode}: sending again removes the reason, and so does keeping the old answer`, async (t) => {
    const m = await page(t, mode);
    await change(m, WHO, 'My street.');
    const first = inLine(m, WHO);
    await click(m, 'Send the change');
    assert.ok(inLine(m, WHO) !== first, 'a second refusal is a new one');
    assert.ok(focused(m) === inLine(m, WHO));
    await click(m, 'Keep the old answer');
    assert.equal(alerts(m.box).length, 0);
    assert.ok(focused(m) === named(m, `Change: ${WHO}`), 'Change has the keyboard');
    await change(m, WHO, 'My street.');
    m.server.refuse = false;
    await click(m, 'Send the change');
    assert.equal(alerts(m.box).length, 0, 'taken');
  });

  test(`${mode}: another message that is taken removes the reason`, async (t) => {
    const m = await page(t, mode);
    await change(m, WHO, 'My street.');
    m.server.refuse = false;
    await change(m, WHERE, 'A tablet.');
    assert.equal(alerts(m.box).length, 0);
  });

  test(`${mode}: a refused idea is told under "Ask me questions", in no line`, async (t) => {
    const m = await page(t, mode);
    await type(find(m.box, (n) => n.nodeName === 'TEXTAREA')!, 'Recipes to share');
    await click(m, 'Ask me questions');
    assert.equal(alerts(m.box).length, 1);
    assert.ok(alerts(m.box)[0].textContent.startsWith(why));
    for (const q of [WHO, WHERE]) assert.equal(alerts(line(m, q)).length, 0);
  });

  test(`${mode}: the reason stays on the page, once, when its question is gone`, async (t) => {
    const m = await page(t, mode);
    await change(m, WHO, 'My street.');
    await m.becomes(talkOf({ state: 'questions', summary: null, answered: [PAIRS[1]], questions: [SHARE] }));
    assert.equal(alerts(m.box).length, 1);
    assert.ok(alerts(m.box)[0].textContent.startsWith(why));
    assert.ok(focused(m) === alerts(m.box)[0], 'the keyboard is not lost with the line');
    assert.equal(alerts(line(m, WHERE)).length, 0);
  });

  test(`${mode}: "What we assumed" points to Change only when something was answered`, async (t) => {
    const m = await page(t, mode);
    assert.ok(byText(m.box, 'p', 'If one is wrong, press "Change" at an answer above, or change your idea and ask again.'));
    await m.becomes(talkOf({ answered: [] }));
    assert.ok(byText(m.box, 'p', 'If one is wrong, change your idea above and ask again.'));
  });
}
