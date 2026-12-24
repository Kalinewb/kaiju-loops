// A send from Idea or Feedback that is still on its way is not sent again from a reopened panel, and a failure is seen there.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { screenSettler } from './helpers/settle.ts';
import { choose, createElement, find, fireWindow, json, mount, props, store } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';

const { IdeaPanel } = await import('../web/src/app/IdeaPanel.tsx');
const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');
const { forgetSends } = await import('../web/src/lib/drafts.ts');

const CHOICES = { projects: [{ id: 'p1', name: 'Notch' }], tasks: [], last: null };
type Which = 'idea' | 'feedback';
const PATH = { idea: '/api/ideas', feedback: '/api/feedback' };
const BUSY = { idea: 'Adding…', feedback: 'Sending…' };
const IDLE = { idea: 'Add', feedback: 'Send' };

const node = (m: Mounted, name: string) => find(m.box, (n) => n.nodeName === name)!;
const field = (m: Mounted, which: Which) => (which === 'idea' ? node(m, 'TEXTAREA') : find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'text')!);
const words = (m: Mounted, which: Which) => props(field(m, which)).value as string;
const button = (m: Mounted) => find(m.box, (n) => n.nodeName === 'BUTTON' && props(n)?.type === 'submit')!;

/** The panels as the app holds them: one at a time, closed with Escape. Each answer is held back until `answer` is called. */
async function app(t: TestContext) {
  forgetSends(); // a send an earlier test left unanswered
  let show: (v: Which | null) => void = () => {};
  const Host = () => {
    const [shown, setShown] = useState<Which | null>(null);
    show = setShown;
    const Panel = shown === 'idea' ? IdeaPanel : FeedbackPanel;
    return createElement(Fragment, null, shown ? createElement(Panel, { key: shown, onClose: () => setShown(null) }) : null);
  };
  const m = await mount(t, () => createElement(Host));
  m.net.on('GET /api/feedback/choices', () => CHOICES);
  const answers: ((r: Response) => void)[] = [];
  for (const path of Object.values(PATH)) m.net.on(`POST ${path}`, () => new Promise<Response>((r) => { answers.push(r); }));
  const settle = screenSettler(m.box, { quietMs: 40, held: () => answers.length }); // the held sends are not waited for
  const open = async (which: Which) => { await act(async () => show(which)); await settle(); };
  const close = async () => { await act(async () => { fireWindow('keydown', { key: 'Escape' }); }); assert.ok(!node(m, 'FORM')); };
  const type = async (which: Which, v: string) => {
    if (which === 'feedback') await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'good')!);
    await act(async () => { props(field(m, which)).onChange({ target: { value: v }, currentTarget: field(m, which) }); });
  };
  const submit = async () => { await act(async () => { props(node(m, 'FORM')).onSubmit({ preventDefault() {} }); }); await settle(); };
  const answer = async (status: number) => {
    await act(async () => { answers.shift()!(status < 300 ? json(status, { id: 'x' }) : json(status, { error: 'The team is resting.' })); });
    await settle();
  };
  const posts = (which: Which) => m.net.sent.filter((s) => s.method === 'POST' && s.path === PATH[which]).length;
  return { m, settle, open, close, type, submit, answer, posts };
}

const assertBusy = (m: Mounted, which: Which) => {
  assert.equal(button(m).textContent, BUSY[which]);
  assert.ok(props(button(m)).disabled);
};
const assertReady = (m: Mounted, which: Which) => {
  assert.equal(button(m).textContent, IDLE[which]);
  assert.ok(!props(button(m)).disabled);
};

for (const which of ['idea', 'feedback'] as const) {
  test(`${which}: a reopened panel says the send is on its way and sends nothing more`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Once only');
    await a.submit();
    await a.close();
    await a.open(which);
    assertBusy(a.m, which);
    await a.submit();
    assert.equal(a.posts(which), 1);
    await a.answer(201);
    assert.equal(words(a.m, which), '');
    await a.type(which, 'New words');
    assertReady(a.m, which);
    await a.submit();
    assert.equal(a.posts(which), 2);
  });

  test(`${which}: two presses before the next drawing send one request`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Once only');
    const form = node(a.m, 'FORM');
    await act(async () => { props(form).onSubmit({ preventDefault() {} }); props(form).onSubmit({ preventDefault() {} }); });
    await a.settle();
    assert.equal(a.posts(which), 1);
  });

  test(`${which}: a refusal is shown in the reopened panel, and one press sends once more`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Kept words');
    await a.submit();
    await a.close();
    await a.open(which);
    await a.answer(500);
    assert.match(a.m.view(), /The team is resting\./);
    assert.equal(words(a.m, which), 'Kept words');
    assertReady(a.m, which);
    await a.submit();
    assert.equal(a.posts(which), 2);
    assert.doesNotMatch(a.m.view(), /The team is resting\./);
  });

  test(`${which}: a refusal that comes while no panel is open is shown by the next one`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Kept words');
    await a.submit();
    await a.close();
    await a.answer(500);
    await a.open(which);
    assert.match(a.m.view(), /The team is resting\./);
    assert.equal(words(a.m, which), 'Kept words');
    assertReady(a.m, which);
  });

  test(`${which}: nothing about a send or its failure is written to storage`, async (t) => {
    const a = await app(t);
    await a.open(which);
    await a.type(which, 'Kept words');
    const before = [...store.entries()];
    await a.submit();
    assert.deepEqual([...store.entries()], before);
    await a.answer(500);
    assert.deepEqual([...store.entries()], before);
  });
}

test('An idea on its way does not hold up feedback', async (t) => {
  const a = await app(t);
  await a.open('idea');
  await a.type('idea', 'An idea');
  await a.submit();
  await a.close();
  await a.open('feedback');
  await a.type('feedback', 'Some feedback');
  assertReady(a.m, 'feedback');
  await a.submit();
  assert.equal(a.posts('feedback'), 1);
});
