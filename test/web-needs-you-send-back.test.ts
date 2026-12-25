// The "Needs you" card of a finished change that waits for an OK: its field, and which button stands out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, filled, mount, press, props } from './helpers/web-harness.ts';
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
  id, kind: 'decision', project: 'Notch', taskId: `N-${id}`, taskTitle: `Title of ${id}`, blocks: 'This task waits for your OK.',
  body: { tech: 'approval required', plain: 'The change is ready. Merge it, send it back to be done again, or drop it.' },
  choices: [{ label: 'Merge it', action: 'approve', primary: true }, { label: 'Send it back', action: 'retry' }, { label: 'Drop it', action: 'drop' }],
  canDismiss: false, takesAnswer: true, ...more,
});
const words = (id: string, first: string) => asked(id, { choices: [{ label: first, action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }] });
const LINE = 'Sent with "Send it back". The next engineer reads this.';

async function now(t: TestContext, questions: () => OpenQuestion[], opts: { mode?: Mode; saved?: Record<string, string> } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)),
    { me: { user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }, saved: opts.saved });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe(m.net.me));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/questions', () => ({ questions: questions() }));
  openStream();
  // E-ink opens no live connection, so it is told to read everything again.
  await act(async () => { if (eventSources[0]) eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'questions' }) }); else refreshAll(); });
  await m.settle();
  const posts = () => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
  return { ...m, posts };
}

type Box = { box: Node_ };
const nodes = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const card = (m: Box, id: string) => nodes(m.box, 'ARTICLE').find((n) => n.textContent.includes(`Title of ${id}`))!;
const field = (m: Box, id: string) => nodes(card(m, id), 'INPUT')[0];
const label = (m: Box, id: string) => nodes(card(m, id), 'LABEL')[0]?.textContent;
const line = (m: Box, id: string) => (card(m, id).all() as Node_[]).find((n) => n.attributes.id === field(m, id).attributes['aria-describedby'])?.textContent;
const type = (m: Box, id: string, text: string) => act(async () => { props(field(m, id)).onChange({ target: { value: text } }); });
const enter = (m: Box, id: string) => act(async () => { props(nodes(card(m, id), 'FORM')[0]).onSubmit({ preventDefault() {} }); });
const button = (m: Box, id: string, name: string) => byText(card(m, id), 'button', name)!;
// The card's answers, in order; the button that shows the other wording is left out.
const order = (m: Box, id: string) => nodes(card(m, id), 'BUTTON').map((b) => b.textContent).filter((x) => !x.startsWith('Show '));
const stands = (m: Box, id: string) => filled(card(m, id)).map((b) => b.textContent);
async function changed(m: { settle: () => Promise<void> }) {
  await act(() => new Promise<void>((done) => setTimeout(done, 100)));
  await m.settle();
}
const AS_BEFORE = ['Merge it', 'Send it back', 'Drop it'];
const TYPED = ['Send it back', 'Merge it', 'Drop it'];

test('the card of an approval has the field with its own label and line; without takesAnswer it has none', async (t) => {
  const m = await now(t, () => [asked('a'), asked('b', { takesAnswer: undefined })]);
  assert.equal(label(m, 'a'), 'What should be different');
  assert.equal(line(m, 'a'), LINE);
  assert.equal(nodes(card(m, 'b'), 'INPUT').length, 0);
  assert.equal(nodes(card(m, 'b'), 'FORM').length, 0);
  assert.deepEqual(order(m, 'b'), AS_BEFORE);
  assert.deepEqual(stands(m, 'b'), ['Merge it']);
});

test('near and over the limit the line is the count, and the send-back button is off', async (t) => {
  const m = await now(t, () => [asked('a')]);
  await type(m, 'a', 'x'.repeat(950));
  assert.equal(line(m, 'a'), 'You have 50 characters left.');
  await type(m, 'a', 'x'.repeat(1001));
  assert.equal(line(m, 'a'), 'That is 1 character too long. Shorten it to send it.');
  assert.equal(props(button(m, 'a', 'Send it back')).disabled, true);
  await enter(m, 'a'); await changed(m);
  assert.deepEqual(m.posts(), []);
});

test('the filled button is first: "Merge it" on an empty field, "Send it back" once something is typed', async (t) => {
  const m = await now(t, () => [asked('a')]);
  for (const [text, buttons] of [['', AS_BEFORE], ['Bigger', TYPED], ['   ', AS_BEFORE], ['Bigger', TYPED], ['', AS_BEFORE]] as const) {
    await type(m, 'a', text);
    assert.deepEqual(order(m, 'a'), buttons, JSON.stringify(text));
    assert.deepEqual(stands(m, 'a'), [buttons[0]], JSON.stringify(text));
  }
});

for (const [how, send] of [
  ['the button', (m: Box) => press(button(m, 'a', 'Send it back'))],
  ['Enter', (m: Box) => enter(m, 'a')],
] as const) {
  test(`typing and ${how} sends one request with "Send it back" and the trimmed text, and offers Undo`, async (t) => {
    let open = [asked('a')];
    const m = await now(t, () => open);
    m.net.on('POST /api/questions/a/answer', () => { open = []; return { ok: true, changeId: 'c1' }; });
    await type(m, 'a', '  Make the title bigger  ');
    await send(m); await changed(m);
    assert.deepEqual(m.posts(), [['/api/questions/a/answer', { choice: 'Send it back', text: 'Make the title bigger' }]]);
    assert.ok(byText(m.box, 'button', 'Undo'));
    assert.equal(dialogs(m.box).length, 0);
  });
}

test('Enter in an empty field, or one with only spaces, sends nothing', async (t) => {
  const m = await now(t, () => [asked('a')]);
  await enter(m, 'a');
  await type(m, 'a', '   ');
  await enter(m, 'a'); await changed(m);
  assert.deepEqual(m.posts(), []);
});

test('"Merge it" and "Drop it" send no text, also when the field holds one', async (t) => {
  const m = await now(t, () => [asked('a'), asked('b')]);
  for (const id of ['a', 'b']) m.net.on(`POST /api/questions/${id}/answer`, () => ({ ok: true, changeId: null }));
  await type(m, 'a', 'Bigger');
  await press(button(m, 'a', 'Merge it')); await changed(m);
  await type(m, 'b', 'Bigger');
  await press(button(m, 'b', 'Drop it')); await changed(m);
  assert.deepEqual(m.posts(), [
    ['/api/questions/a/answer', { choice: 'Merge it' }],
    ['/api/questions/b/answer', { choice: 'Drop it' }],
  ]);
});

test('the keyboard stays on "Merge it" when the order changes', async (t) => {
  const m = await now(t, () => [asked('a')]);
  const merge = button(m, 'a', 'Merge it');
  merge.focus();
  for (const text of ['Bigger', '']) {
    await type(m, 'a', text);
    assert.equal(button(m, 'a', 'Merge it'), merge, 'the same button, not one drawn anew');
    assert.equal((document as unknown as { activeElement: unknown }).activeElement, merge);
  }
});

test('cards that ask for an answer or another try keep their label, button order and Enter', async (t) => {
  const m = await now(t, () => [words('a', 'I answered it'), words('b', 'Try again')]);
  for (const [id, first, name] of [['a', 'I answered it', 'Your answer'], ['b', 'Try again', 'What to try next']]) {
    m.net.on(`POST /api/questions/${id}/answer`, () => ({ ok: true, changeId: null }));
    assert.equal(label(m, id), name);
    assert.equal(line(m, id), 'The next engineer reads this.');
    for (const text of ['', 'Blue']) {
      await type(m, id, text);
      assert.deepEqual(order(m, id), [first, 'Drop this task']);
      assert.deepEqual(stands(m, id), [first]);
    }
    await type(m, id, '');
    await enter(m, id); await changed(m);
  }
  assert.deepEqual(m.posts(), [
    ['/api/questions/a/answer', { choice: 'I answered it' }],
    ['/api/questions/b/answer', { choice: 'Try again' }],
  ]);
});

for (const [how, opts] of [
  ['Simple', {}], ['Advanced', { mode: 'advanced' }], ['E-ink', { saved: { 'vibmngr-appearance': 'eink' } }],
] as const) {
  test(`it holds in ${how}`, async (t) => {
    const m = await now(t, () => [asked('a')], opts);
    assert.equal(label(m, 'a'), 'What should be different');
    assert.equal(line(m, 'a'), LINE);
    assert.deepEqual(stands(m, 'a'), ['Merge it']);
    await type(m, 'a', 'Bigger');
    assert.deepEqual(order(m, 'a'), TYPED);
    assert.deepEqual(stands(m, 'a'), ['Send it back']);
    assert.equal(dialogs(m.box).length, 0);
  });
}
