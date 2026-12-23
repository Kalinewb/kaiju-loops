// What was typed in Idea or Feedback survives closing the panel, and Undo brings back what was sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, fireWindow, json, mount, press, props, store } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { FeedbackChoices } from '../shared/feedback.ts';

const { IdeaPanel } = await import('../web/src/app/IdeaPanel.tsx');
const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { IDEA_DRAFT_KEY, FEEDBACK_DRAFT_KEY } = await import('../web/src/lib/drafts.ts');

const CHOICES: FeedbackChoices = {
  projects: [{ id: 'p1', name: 'Notch' }, { id: 'p2', name: 'Kaiju Planner' }],
  tasks: [{ id: 'N-12', title: 'Describe any installed plugin' }, { id: 'N-7', title: 'Faster board' }],
  last: { id: 'N-12', title: 'Describe any installed plugin' },
};

type Which = 'idea' | 'feedback';

/** The panel as the app holds it: closing takes it off the page, and `reopen` puts a new one there. */
async function open(t: TestContext, which: Which, choices: FeedbackChoices = CHOICES, saved?: Record<string, string>) {
  let show: (v: boolean) => void = () => {};
  const Panel = which === 'idea' ? IdeaPanel : FeedbackPanel;
  const Host = () => {
    const [shown, setShown] = useState(true);
    show = setShown;
    return createElement(Fragment, null, shown ? createElement(Panel, { onClose: () => setShown(false) }) : null, createElement(ToastHost));
  };
  const m = await mount(t, () => createElement(Host), { saved });
  m.net.on('GET /api/feedback/choices', () => choices);
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => { markStale(); });
  await m.settle();
  const reopen = async () => { await act(async () => show(true)); await m.settle(); };
  const reopenNow = async () => show(true); // without waiting for requests that are still on their way
  return Object.assign(m, { reopen, reopenNow });
}

const node = (m: Mounted, name: string) => find(m.box, (n) => n.nodeName === name)!;
const value = (m: Mounted, name: string) => props(node(m, name)).value as string;
const change = async (m: Mounted, name: string, v: string) => { const n = node(m, name); await act(async () => { props(n).onChange({ target: { value: v }, currentTarget: n }); }); };
const radio = (m: Mounted, label: string) => find(m.box, (n) => n.nodeName === 'INPUT' && n.parentNode?.textContent === label)!;
const verdictRadio = (m: Mounted, v: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === v)!;
const submit = async (m: Mounted) => { await act(async () => { props(node(m, 'FORM')).onSubmit({ preventDefault() {} }); }); await m.settle(); };
const gone = (m: Mounted) => assert.ok(!node(m, 'FORM'), 'the panel is closed');
const escape = async (m: Mounted) => { await act(async () => { fireWindow('keydown', { key: 'Escape' }); }); gone(m); };
const beside = async (m: Mounted) => { const scrim = find(m.box, (n) => 'data-scrim' in n.attributes)!; await act(async () => { props(scrim).onClick(); }); gone(m); };
const closeButton = async (m: Mounted) => { await press(byText(m.box, 'button', 'Close')); gone(m); };
const undo = async (m: Mounted) => { await press(byText(m.box, 'button', 'Undo')); await m.settle(); };
const accept = (m: Mounted, path: string) => {
  m.net.on(`POST ${path}`, () => new Response(JSON.stringify({ id: 'x' }), { status: 201, headers: { 'x-change-id': 'c1' } }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
};

for (const [how, close] of [['Escape', escape], ['a click beside the panel', beside], ['Close', closeButton]] as const) {
  test(`Idea: the text and the picked project are there again after ${how}`, async (t) => {
    const m = await open(t, 'idea');
    await change(m, 'TEXTAREA', 'A long idea\nwith two lines');
    await change(m, 'SELECT', 'p2');
    await close(m);
    await m.reopen();
    assert.equal(value(m, 'TEXTAREA'), 'A long idea\nwith two lines');
    assert.equal(value(m, 'SELECT'), 'p2');
  });
}

test('Idea: a project that was not picked is not kept', async (t) => {
  const m = await open(t, 'idea');
  await change(m, 'TEXTAREA', 'x');
  assert.deepEqual(JSON.parse(store.get(IDEA_DRAFT_KEY)!), { text: 'x', project: null });
});

test('Feedback: Good or Bad, the subject, the task and the note come back', async (t) => {
  const m = await open(t, 'feedback');
  await choose(verdictRadio(m, 'bad'));
  await choose(radio(m, 'A task I pick'));
  await change(m, 'SELECT', 'N-7');
  await typeNote(m, 'too slow');
  await escape(m);
  await m.reopen();
  assert.ok(props(verdictRadio(m, 'bad')).checked);
  assert.ok(props(radio(m, 'A task I pick')).checked);
  assert.equal(value(m, 'SELECT'), 'N-7');
  assert.equal(props(noteOf(m)).value, 'too slow');
});

const KEPT = { verdict: 'good', about: 'screen', picked: 'the board', taskId: '', note: 'nice' };
const noteOf = (m: Mounted) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.type === 'text')!;
const typeNote = async (m: Mounted, v: string) => { await act(async () => { props(noteOf(m)).onChange({ target: { value: v }, currentTarget: noteOf(m) }); }); };

test('Feedback: the picked place comes back', async (t) => {
  const m = await open(t, 'feedback', CHOICES, { [FEEDBACK_DRAFT_KEY]: JSON.stringify(KEPT) });
  assert.match(m.view(), /Picked: the board/);
  assert.equal(props(noteOf(m)).value, 'nice');
});

test('Feedback: a kept task that is no longer listed counts as not picked', async (t) => {
  const m = await open(t, 'feedback', CHOICES, { [FEEDBACK_DRAFT_KEY]: JSON.stringify({ ...KEPT, about: 'task', taskId: 'N-99' }) });
  assert.equal(value(m, 'SELECT'), '');
  assert.match(m.view(), /Pick a task first\./);
});

test('Idea: an accepted send leaves nothing for the next opening', async (t) => {
  const m = await open(t, 'idea');
  accept(m, '/api/ideas');
  await change(m, 'TEXTAREA', 'Sent words');
  await change(m, 'SELECT', 'p2');
  await submit(m);
  await closeButton(m);
  await m.reopen();
  assert.equal(value(m, 'TEXTAREA'), '');
  assert.equal(value(m, 'SELECT'), 'all');
});

test('Idea: a refused send keeps the words', async (t) => {
  const m = await open(t, 'idea');
  m.net.on('POST /api/ideas', () => json(500, { error: 'No.' }));
  await change(m, 'TEXTAREA', 'Kept words');
  await submit(m);
  await escape(m);
  await m.reopen();
  assert.equal(value(m, 'TEXTAREA'), 'Kept words');
});

test('Feedback: an accepted send empties the panel, a refused one keeps it', async (t) => {
  const m = await open(t, 'feedback');
  m.net.on('POST /api/feedback', () => json(500, { error: 'No.' }));
  await choose(verdictRadio(m, 'good'));
  await typeNote(m, 'nice');
  await submit(m);
  await escape(m);
  await m.reopen();
  assert.equal(props(noteOf(m)).value, 'nice');
  accept(m, '/api/feedback');
  await submit(m);
  await closeButton(m);
  await m.reopen();
  assert.equal(props(noteOf(m)).value, '');
  assert.equal(props(verdictRadio(m, 'good')).checked, false);
});

test('Idea: Undo after closing brings the sent words back on the next opening', async (t) => {
  const m = await open(t, 'idea');
  accept(m, '/api/ideas');
  await change(m, 'TEXTAREA', 'Sent words');
  await change(m, 'SELECT', 'p2');
  await submit(m);
  await closeButton(m);
  await undo(m);
  await m.reopen();
  assert.equal(value(m, 'TEXTAREA'), 'Sent words');
  assert.equal(value(m, 'SELECT'), 'p2');
});

for (const when of ['open', 'closed'] as const) {
  test(`Idea: Undo keeps newer words and the newer project (panel ${when})`, async (t) => {
    const m = await open(t, 'idea');
    accept(m, '/api/ideas');
    await change(m, 'TEXTAREA', 'Sent words');
    await change(m, 'SELECT', 'p2');
    await submit(m);
    await closeButton(m);
    await m.reopen();
    await change(m, 'TEXTAREA', 'New words');
    await change(m, 'SELECT', 'p1');
    if (when === 'closed') await escape(m);
    await undo(m);
    if (when === 'closed') await m.reopen();
    assert.equal(value(m, 'TEXTAREA'), 'Sent words\nNew words');
    assert.equal(value(m, 'SELECT'), 'p1');
  });
}

test('Feedback: Undo after closing and typing again keeps both notes and the newer choices', async (t) => {
  const m = await open(t, 'feedback');
  accept(m, '/api/feedback');
  await choose(verdictRadio(m, 'good'));
  await choose(radio(m, 'A task I pick'));
  await change(m, 'SELECT', 'N-7');
  await typeNote(m, 'first');
  await submit(m);
  await closeButton(m);
  await m.reopen();
  await choose(verdictRadio(m, 'bad'));
  await typeNote(m, 'second');
  await undo(m);
  assert.equal(props(noteOf(m)).value, 'first second');
  assert.ok(props(verdictRadio(m, 'bad')).checked);
  assert.equal(value(m, 'SELECT'), 'N-7');
});

test('Idea: words typed while the send was on its way are kept', async (t) => {
  const m = await open(t, 'idea');
  let answer: (r: Response) => void = () => {};
  m.net.on('POST /api/ideas', () => new Promise<Response>((r) => { answer = r; }));
  await change(m, 'TEXTAREA', 'First');
  await act(async () => { props(node(m, 'FORM')).onSubmit({ preventDefault() {} }); }); // the answer is still to come
  await change(m, 'TEXTAREA', 'First and more');
  await act(async () => answer(json(201, { id: 'i1' })));
  await m.settle();
  await closeButton(m);
  await m.reopen();
  assert.equal(value(m, 'TEXTAREA'), 'First and more');
});

test('Idea: a send accepted after the panel was opened again empties it', async (t) => {
  const m = await open(t, 'idea');
  let answer: (r: Response) => void = () => {};
  m.net.on('POST /api/ideas', () => new Promise<Response>((r) => { answer = r; }));
  await change(m, 'TEXTAREA', 'First');
  await act(async () => { props(node(m, 'FORM')).onSubmit({ preventDefault() {} }); });
  await act(async () => { fireWindow('keydown', { key: 'Escape' }); });
  await act(async () => { await m.reopenNow(); });
  await act(async () => answer(json(201, { id: 'i1' })));
  await m.settle();
  assert.equal(value(m, 'TEXTAREA'), '');
});

test('Unreadable drafts open an empty panel', async (t) => {
  const m = await open(t, 'idea', CHOICES, { [IDEA_DRAFT_KEY]: '{not json' });
  assert.equal(value(m, 'TEXTAREA'), '');
});

for (const which of ['idea', 'feedback'] as const) {
  test(`With storage that throws, ${which} opens, takes text, sends and undoes`, async (t) => {
    const real = globalThis.localStorage;
    const refuse = () => { throw new Error('blocked'); };
    Object.assign(globalThis, { localStorage: { getItem: refuse, setItem: refuse, removeItem: refuse } });
    t.after(() => { Object.assign(globalThis, { localStorage: real }); });
    const m = await open(t, which);
    accept(m, which === 'idea' ? '/api/ideas' : '/api/feedback');
    if (which === 'idea') await change(m, 'TEXTAREA', 'Words');
    else { await choose(verdictRadio(m, 'good')); await typeNote(m, 'Words'); }
    await submit(m);
    assert.equal(m.net.sent.filter((s) => s.method === 'POST').length, 1);
    await undo(m);
    assert.equal(which === 'idea' ? value(m, 'TEXTAREA') : props(noteOf(m)).value, 'Words');
  });
}
