// After an idea is taken, the panel and the Now box show the sentence's plain wording in Simple and the technical one in
// Advanced, also when the mode changes while it stands. The Feedback panel has one sentence for both modes.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { screenSettler } from './helpers/settle.ts';
import { choose, createElement, find, fireWindow, json, mount, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import { words } from '../shared/words.ts';

const { IdeaPanel, IDEA_SAVED } = await import('../web/src/app/IdeaPanel.tsx');
const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');
const { Ask } = await import('../web/src/screens/now/Ask.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { forgetSends } = await import('../web/src/lib/drafts.ts');

const NOTE = words('idea_saved_shaping', { id: 'i1', taskId: 'N-7' });
const FEEDBACK = 'Saved. The next task starts with your feedback.';
const MODES: Mode[] = ['simple', 'advanced'];
const me = (mode: Mode) => ({ user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' as const });
const switchTo = (mode: Mode) => act(async () => { setMe(me(mode)); });

const all = (m: Mounted) => m.box.all() as Node_[];
const statuses = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'status');
const said = (m: Mounted) => statuses(m).map((n) => n.textContent);

/** The wording of `mode` is the one status, and the other is nowhere on the page. */
function shows(m: Mounted, mode: Mode) {
  const [mine, not] = mode === 'simple' ? [NOTE.plain, NOTE.tech] : [NOTE.tech, NOTE.plain];
  assert.deepEqual(said(m), [mine]);
  assert.ok(!m.box.textContent.includes(not));
  const status = statuses(m)[0]!;
  assert.equal(find(status, (n) => n.attributes.class === 'mono') !== undefined, mode === 'advanced');
  assert.equal(find(status, (n) => n.nodeName === 'BUTTON'), undefined);
}

async function send(m: Mounted, node: 'TEXTAREA' | 'INPUT', reply: object) {
  m.net.on('POST /api/ideas', () => json(201, reply));
  const field = find(m.box, (n) => n.nodeName === node) as Node_;
  await act(async () => { props(field).onChange({ target: { value: 'Show a message' }, currentTarget: field }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await m.settle();
}

const panel = (t: TestContext, mode: Mode) => mount(t, () => createElement(IdeaPanel, { onClose() {} }), { me: me(mode) });
const box = (t: TestContext, mode: Mode) => {
  const router = createMemoryRouter([{ path: '*', element: createElement(Ask, { since: 0 }) }], { initialEntries: ['/now'] });
  return mount(t, () => createElement(RouterProvider, { router }), { me: me(mode) });
};

for (const [name, open, node] of [['the Idea panel', panel, 'TEXTAREA'], ['the Now box', box, 'INPUT']] as const) {
  for (const mode of MODES) {
    test(`${name}, ${mode}: the accepted idea is said in the mode's wording`, async (t) => {
      forgetSends();
      const m = await open(t, mode);
      await switchTo(mode);
      await send(m, node, { id: 'i1', note: NOTE });
      shows(m, mode);
    });
  }

  test(`${name}: the sentence follows the mode while it stands`, async (t) => {
    forgetSends();
    const m = await open(t, 'simple');
    await switchTo('simple');
    await send(m, node, { id: 'i1', note: NOTE });
    for (const mode of ['advanced', 'simple'] as const) {
      await switchTo(mode);
      shows(m, mode);
    }
  });

  for (const [what, reply, plain] of [
    ['a reply without a note', { id: 'i1' }, IDEA_SAVED],
    ['a note with only a plain wording', { id: 'i1', note: { plain: 'Saved for later.' } }, 'Saved for later.'],
  ] as const) {
    test(`${name}, advanced: ${what} shows the plain sentence`, async (t) => {
      forgetSends();
      const m = await open(t, 'advanced');
      await switchTo('advanced');
      await send(m, node, reply);
      assert.deepEqual(said(m), [plain]);
    });
  }
}

type Which = 'idea' | 'feedback';

/** A panel that is closed with Escape and opened again while what it sent is still on its way. */
async function reopened(t: TestContext, which: Which, mode: Mode, reply: object) {
  forgetSends();
  let show: (v: Which | null) => void = () => {};
  const Host = () => {
    const [shown, setShown] = useState<Which | null>(null);
    show = setShown;
    const Panel = shown === 'idea' ? IdeaPanel : FeedbackPanel;
    return createElement(Fragment, null, shown ? createElement(Panel, { key: shown, onClose: () => setShown(null) }) : null);
  };
  const m = await mount(t, () => createElement(Host), { me: me(mode) });
  await switchTo(mode);
  m.net.on('GET /api/feedback/choices', () => ({ projects: [], tasks: [], last: null }));
  let answer: (r: Response) => void = () => {};
  let held = 0;
  m.net.on(which === 'idea' ? 'POST /api/ideas' : 'POST /api/feedback', () => new Promise<Response>((r) => { held = 1; answer = r; }));
  const settle = screenSettler(m.box, { quietMs: 40, held: () => held });
  const open = async () => { await act(async () => show(which)); await settle(); };
  await open();
  if (which === 'feedback') await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'good'));
  const field = find(m.box, (n) => (which === 'idea' ? n.nodeName === 'TEXTAREA' : n.nodeName === 'INPUT' && props(n)?.type === 'text'))!;
  await act(async () => { props(field).onChange({ target: { value: 'Once only' }, currentTarget: field }); });
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  await settle();
  await act(async () => { fireWindow('keydown', { key: 'Escape' }); });
  await open();
  await act(async () => { held = 0; answer(json(201, reply)); });
  await settle();
  return m;
}

/** The sentence among the panel's other status lines. */
const sentence = (m: Mounted, ...any: string[]) => said(m).filter((s) => any.includes(s));

for (const mode of MODES) {
  test(`the Idea panel opened again, ${mode}: the sentence is in the mode's wording and follows it`, async (t) => {
    const m = await reopened(t, 'idea', mode, { id: 'i1', note: NOTE });
    shows(m, mode);
    const next = mode === 'simple' ? 'advanced' : 'simple';
    await switchTo(next);
    shows(m, next);
  });

  test(`the Feedback panel, ${mode}: the server's sentence, also when opened again`, async (t) => {
    const again = await reopened(t, 'feedback', mode, { id: 'f1', outcome: FEEDBACK });
    assert.deepEqual(sentence(again, FEEDBACK), [FEEDBACK]);

    forgetSends();
    const m = await mount(t, () => createElement(FeedbackPanel, { onClose() {} }), { me: me(mode) });
    await switchTo(mode);
    m.net.on('GET /api/feedback/choices', () => ({ projects: [], tasks: [], last: null }));
    m.net.on('POST /api/feedback', () => json(201, { id: 'f2', outcome: FEEDBACK }));
    await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'good'));
    await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
    await m.settle();
    assert.deepEqual(sentence(m, FEEDBACK), [FEEDBACK]);
  });
}
