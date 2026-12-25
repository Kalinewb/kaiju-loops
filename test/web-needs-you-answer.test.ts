// The field on a "Needs you" card: its label, what the button and Enter send, the limit, and what keeps the typed text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, filled, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const none = { tech: 'none', plain: 'None.' };
const board: NowAnswer = {
  projects: 1, since: midnight(), cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const asked = (id: string, more: Partial<OpenQuestion> = {}): OpenQuestion => ({
  id, kind: 'question', project: 'Notch', taskId: `N-${id}`, taskTitle: `Title of ${id}`, blocks: 'This task waits for your answer.',
  body: { tech: 'engineer asked a question', plain: 'The engineer asks which colour.' },
  choices: [{ label: 'I answered it', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }], canDismiss: false, takesAnswer: true, ...more,
});
const stuck = (id: string): OpenQuestion => asked(id, {
  body: { tech: 'attempt cap reached', plain: 'The engineers did not get it working.' },
  choices: [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }],
});

async function now(t: TestContext, questions: () => OpenQuestion[], opts: { mode?: Mode; saved?: Record<string, string> } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)),
    { me: { user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }, saved: opts.saved });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe(m.net.me));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/questions', () => ({ questions: questions() }));
  openStream();
  const reread = async () => {
    // E-ink opens no live connection, so it is told to read everything again.
    await act(async () => { if (eventSources[0]) eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'questions' }) }); else refreshAll(); });
    await m.settle();
  };
  await reread();
  const posts = () => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
  return { ...m, reread, posts };
}

type Box = { box: Node_ };
const nodes = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const card = (m: Box, id: string) => nodes(m.box, 'ARTICLE').find((n) => n.textContent.includes(`Title of ${id}`))!;
const field = (m: Box, id: string) => nodes(card(m, id), 'INPUT')[0];
const label = (m: Box, id: string) => nodes(card(m, id), 'LABEL')[0]?.textContent;
/** The line under the field, found by the field's own description. */
const line = (m: Box, id: string) => (card(m, id).all() as Node_[]).find((n) => n.attributes.id === field(m, id).attributes['aria-describedby'])?.textContent;
const value = (m: Box, id: string) => props(field(m, id)).value as string;
const type = (m: Box, id: string, text: string) => act(async () => { props(field(m, id)).onChange({ target: { value: text } }); });
const enter = (m: Box, id: string) => act(async () => { props(nodes(card(m, id), 'FORM')[0]).onSubmit({ preventDefault() {} }); });
const button = (m: Box, id: string, name: string) => byText(card(m, id), 'button', name)!;
async function changed(m: { settle: () => Promise<void> }) {
  await act(() => new Promise<void>((done) => setTimeout(done, 100)));
  await m.settle();
}

test('the field stands on the card with the label of its question, and only where words can be sent', async (t) => {
  const m = await now(t, () => [asked('a'), stuck('b'), asked('c', { takesAnswer: undefined })]);
  assert.equal(label(m, 'a'), 'Your answer');
  assert.equal(label(m, 'b'), 'What to try next');
  for (const id of ['a', 'b']) assert.equal(line(m, id), 'The next engineer reads this.');
  const parts = card(m, 'a').textContent;
  assert.ok(parts.indexOf('which colour') < parts.indexOf('Your answer') && parts.indexOf('Your answer') < parts.indexOf('I answered it'), 'between the question and the buttons');
  assert.equal(nodes(card(m, 'c'), 'INPUT').length, 0);
  assert.equal(nodes(card(m, 'c'), 'FORM').length, 0);
});

for (const [how, send] of [
  ['the button', (m: Box) => press(button(m, 'a', 'I answered it'))],
  ['Enter', (m: Box) => enter(m, 'a')],
] as const) {
  test(`typing and ${how} sends one request with the choice and the trimmed text, and offers Undo`, async (t) => {
    let open = [asked('a')];
    const m = await now(t, () => open);
    m.net.on('POST /api/questions/a/answer', () => { open = []; return { ok: true, changeId: 'c1' }; });
    await type(m, 'a', '  Use the blue one  ');
    await send(m); await changed(m);
    assert.deepEqual(m.posts(), [['/api/questions/a/answer', { choice: 'I answered it', text: 'Use the blue one' }]]);
    assert.match(m.view(), /Answered: I answered it\./);
    assert.ok(byText(m.box, 'button', 'Undo'));
    assert.equal(dialogs(m.box).length, 0);
  });
}

test('a blank field sends only the choice, and "Drop this task" never sends the text', async (t) => {
  const m = await now(t, () => [asked('a'), asked('b'), asked('c')]);
  for (const id of ['a', 'b', 'c']) m.net.on(`POST /api/questions/${id}/answer`, () => ({ ok: true, changeId: null }));
  await press(button(m, 'a', 'I answered it')); await changed(m);
  await type(m, 'b', '   ');
  await enter(m, 'b'); await changed(m);
  await type(m, 'c', 'Not wanted any more');
  await press(button(m, 'c', 'Drop this task')); await changed(m);
  assert.deepEqual(m.posts(), [
    ['/api/questions/a/answer', { choice: 'I answered it' }],
    ['/api/questions/b/answer', { choice: 'I answered it' }],
    ['/api/questions/c/answer', { choice: 'Drop this task' }],
  ]);
});

test('near the limit the line counts what is left; over it, neither the button nor Enter sends and nothing is cut', async (t) => {
  const m = await now(t, () => [asked('a')]);
  await type(m, 'a', 'x'.repeat(950));
  assert.equal(line(m, 'a'), 'You have 50 characters left.');
  await type(m, 'a', 'x'.repeat(1001));
  assert.equal(line(m, 'a'), 'That is 1 character too long. Shorten it to send it.');
  assert.equal(value(m, 'a').length, 1001);
  assert.equal(field(m, 'a').attributes.maxlength, undefined);
  assert.equal(props(button(m, 'a', 'I answered it')).disabled, true);
  await press(button(m, 'a', 'I answered it'));
  await enter(m, 'a'); await changed(m);
  assert.deepEqual(m.posts(), []);
});

test('the count has its technical wording in Advanced', async (t) => {
  const m = await now(t, () => [asked('a')], { mode: 'advanced' });
  await type(m, 'a', 'x'.repeat(950));
  assert.equal(line(m, 'a'), 'hint length: 50 characters left after trimming');
});

test('the text stays with its question after a refusal, a re-read and an Undo', async (t) => {
  let open = [asked('a')];
  const m = await now(t, () => open);
  m.net.on('POST /api/questions/a/answer', () => json(409, { error: 'Not now.' }));
  await type(m, 'a', 'Use the blue one');
  await press(button(m, 'a', 'I answered it')); await changed(m);
  assert.match(m.view(), /Not now\./);
  assert.equal(value(m, 'a'), 'Use the blue one');
  await m.reread();
  assert.equal(value(m, 'a'), 'Use the blue one');
  m.net.on('POST /api/questions/a/answer', () => { open = []; return { ok: true, changeId: 'c1' }; });
  m.net.on('POST /api/undo/c1', () => { open = [asked('a')]; return { ok: true, changeId: 'c2' }; });
  await press(button(m, 'a', 'I answered it')); await changed(m);
  assert.match(m.view(), /Nothing needs you\./);
  await press(byText(m.box, 'button', 'Undo')); await changed(m);
  assert.equal(value(m, 'a'), 'Use the blue one');
});

test('the text is still there after another E-ink page', async (t) => {
  const m = await now(t, () => ['a', 'b', 'c', 'd'].map((id) => asked(id)), { saved: { 'vibmngr-appearance': 'eink' } });
  await type(m, 'a', 'Use the blue one');
  await press(byText(m.box, 'button', 'Next page'));
  assert.equal(card(m, 'a'), undefined);
  assert.equal(value(m, 'd'), '');
  await press(byText(m.box, 'button', 'Previous page'));
  assert.equal(value(m, 'a'), 'Use the blue one');
});

test('when the question above leaves, the text and the keyboard stay with their own card', async (t) => {
  let open = [asked('a'), asked('b')];
  const m = await now(t, () => open);
  await type(m, 'b', 'For the second');
  const box = field(m, 'b');
  box.focus();
  open = [asked('b')];
  await m.reread();
  assert.equal(field(m, 'b'), box, 'the same text box, not one drawn anew');
  assert.ok(box.isConnected);
  assert.equal((document as unknown as { activeElement: unknown }).activeElement, box);
  assert.equal(value(m, 'b'), 'For the second');
});

test('Simple shows no id or technical text beside the field; one filled button per card and no dialog', async (t) => {
  const m = await now(t, () => [asked('a'), stuck('b')]);
  await type(m, 'a', 'x'.repeat(950));
  for (const id of ['a', 'b']) {
    for (const hidden of [`N-${id}`, 'attempt cap', 'engineer asked a question', 'hint length']) assert.equal(card(m, id).textContent.includes(hidden), false, hidden);
    assert.equal(filled(card(m, id)).length, 1);
  }
  assert.equal(dialogs(m.box).length, 0);
});
