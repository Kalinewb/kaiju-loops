// What was typed on a "Needs you" card is still there after another screen, another project or a page load.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, filled, mount, press, props, store } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setScope } = await import('../web/src/lib/scope.ts');

const KEY = 'vibmngr-draft-answers';
const midnight = () => new Date().setHours(0, 0, 0, 0);
const none = { tech: 'none', plain: 'None.' };
const board: NowAnswer = {
  projects: 2, since: midnight(), cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const asked = (id: string): OpenQuestion => ({
  id, kind: 'question', project: 'Notch', projectId: 'p1', taskId: `N-${id}`, taskTitle: `Title of ${id}.`, blocks: null,
  body: { tech: 'which colour', plain: 'Which colour?' },
  choices: [{ label: 'I answered it', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }],
  canDismiss: false, takesAnswer: true,
});
const finished = (id: string): OpenQuestion => ({
  ...asked(id), kind: 'decision',
  choices: [{ label: 'Merge it', action: 'approve', primary: true }, { label: 'Send it back', action: 'retry' }],
});
const TWO = () => [asked('a'), asked('b')];

async function now(t: TestContext, questions: () => OpenQuestion[] = TWO, saved?: Record<string, string>) {
  const router = createMemoryRouter([
    { path: '/now', element: createElement(NowScreen) },
    { path: '/other', element: createElement('p', null, 'Another screen') },
  ], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved });
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', values: { name: 'Notch' } }, { id: 'p2', values: { name: 'Planner' } }] }));
  for (const project of ['', '&project=p1', '&project=p2']) m.net.on(`GET /api/now?since=${midnight()}${project}`, () => board);
  m.net.on('GET /api/questions', () => ({ questions: questions() }));
  openStream();
  // 'loops' also reads the project list again, which was first asked for before it had an answer here.
  const reread = async () => {
    for (const topic of ['questions', 'loops']) await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic }) }); });
    await act(() => new Promise<void>((done) => setTimeout(done, 100)));
    await m.settle();
  };
  await reread();
  const go = async (path: string) => { await act(async () => { await router.navigate(path); }); await m.settle(); };
  const leaveAndReturn = async () => {
    await go('/other');
    assert.equal(nodes(m.box, 'ARTICLE').length, 0, 'the cards are gone');
    await go('/now');
  };
  const choose = async (id: string) => { await act(async () => setScope(id)); await m.settle(); };
  const posts = () => m.net.sent.filter((s) => s.method === 'POST').map((s) => [s.path, s.body]);
  return { ...m, go, leaveAndReturn, choose, posts, reread };
}

type Box = { box: Node_ };
const nodes = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const card = (m: Box, id: string) => nodes(m.box, 'ARTICLE').find((n) => n.textContent.includes(`Title of ${id}.`))!;
const field = (m: Box, id: string) => nodes(card(m, id), 'INPUT')[0];
const value = (m: Box, id: string) => props(field(m, id)).value as string;
const type = (m: Box, id: string, text: string) => act(async () => { props(field(m, id)).onChange({ target: { value: text } }); });
const button = (m: Box, id: string, name: string) => byText(card(m, id), 'button', name)!;
const stands = (m: Box, id: string) => filled(card(m, id)).map((b) => b.textContent);
const focused = () => (document as unknown as { activeElement: unknown }).activeElement;
const kept = () => JSON.parse(store.get(KEY) ?? 'null') as [string, string][] | null;

test('a text is back in its own card after another screen, and the keyboard is not moved', async (t) => {
  const m = await now(t);
  await type(m, 'a', 'Blue, the dark one');
  await m.leaveAndReturn();
  assert.equal(value(m, 'a'), 'Blue, the dark one');
  assert.equal(value(m, 'b'), '');
  assert.ok(!(m.box.all() as Node_[]).includes(focused() as Node_), 'nothing on the page has the keyboard');
});

test('the same after another project was chosen and then the first one again', async (t) => {
  const m = await now(t);
  await m.choose('p1');
  await type(m, 'a', 'Blue');
  const before = field(m, 'a');
  await m.choose('p2'); // the other project has no question of its own here
  assert.equal(nodes(m.box, 'ARTICLE').length, 0);
  await m.choose('p1');
  assert.notEqual(field(m, 'a'), before, 'the card was drawn anew');
  assert.equal(value(m, 'a'), 'Blue');
  assert.equal(value(m, 'b'), '');
});

test('the same after the page is drawn afresh from the storage, with the count near the limit', async (t) => {
  let saved = '';
  const long = 'x'.repeat(950);
  await t.test('first page', async (s) => {
    const m = await now(s);
    await type(m, 'a', long);
    await type(m, 'b', 'y'.repeat(1001));
    saved = store.get(KEY)!;
  });
  const m = await now(t, TWO, { [KEY]: saved });
  assert.equal(value(m, 'a'), long);
  assert.equal(value(m, 'b'), 'y'.repeat(1001), 'nothing is cut off');
  assert.ok(card(m, 'a').textContent.includes('You have 50 characters left.'));
  assert.equal(props(button(m, 'b', 'I answered it')).disabled, true);
});

test('on return, pressing the button sends the kept text once, with the right choice', async (t) => {
  const m = await now(t);
  m.net.on('POST /api/questions/a/answer', () => ({ ok: true, changeId: null }));
  await type(m, 'a', '  Blue  ');
  await m.leaveAndReturn();
  assert.deepEqual(m.posts(), []);
  await press(button(m, 'a', 'I answered it'));
  await m.settle();
  assert.deepEqual(m.posts(), [['/api/questions/a/answer', { choice: 'I answered it', text: 'Blue' }]]);
});

test('on the card of a finished change "Send it back" is the filled button on return', async (t) => {
  const m = await now(t, () => [finished('a')]);
  await type(m, 'a', 'A bigger title');
  await m.leaveAndReturn();
  assert.deepEqual(stands(m, 'a'), ['Send it back']);
});

test('after sending, leaving, returning and Undo, the question has its text again', async (t) => {
  let open = TWO();
  const m = await now(t, () => open);
  m.net.on('POST /api/questions/a/answer', () => { open = [asked('b')]; return { ok: true, changeId: 'c1' }; });
  m.net.on('POST /api/undo/c1', () => { open = TWO(); return { ok: true, changeId: 'c2' }; });
  await type(m, 'a', 'Blue');
  await press(button(m, 'a', 'I answered it'));
  await m.reread();
  assert.equal(card(m, 'a'), undefined);
  await m.leaveAndReturn();
  await press(byText(m.box, 'button', 'Undo'));
  await m.reread();
  assert.equal(value(m, 'a'), 'Blue');
});

test('an emptied field stays empty on return, and the key is gone when no text is left', async (t) => {
  const m = await now(t);
  await type(m, 'a', 'Blue');
  await type(m, 'b', 'Red');
  await type(m, 'a', '');
  assert.deepEqual(kept(), [['b', 'Red']]);
  await m.leaveAndReturn();
  assert.equal(value(m, 'a'), '');
  assert.equal(value(m, 'b'), 'Red');
  await type(m, 'b', '   ');
  assert.equal(store.has(KEY), false, 'only spaces are not kept');
  assert.equal(value(m, 'b'), '   ', 'but stay in the field while the page is open');
});

test('with 21 texts the oldest one is not kept', async (t) => {
  // Ids made of digits, which an object would put in another order than they were typed in.
  const older: [string, string][] = Array.from({ length: 18 }, (_, i) => [String(100 - i), `old ${i}`]);
  const m = await now(t, TWO, { [KEY]: JSON.stringify([['oldest', 'first'], ...older]) });
  await type(m, 'a', 'twentieth');
  assert.equal(kept()!.length, 20);
  assert.equal(kept()![0][0], 'oldest');
  await type(m, 'b', 'twenty-first');
  assert.deepEqual(kept()!.map(([id]) => id), [...older.map(([id]) => id), 'a', 'b']);
});

test('a text changed again counts as new', async (t) => {
  const older: [string, string][] = Array.from({ length: 18 }, (_, i) => [`q${i}`, 'old']);
  const m = await now(t, TWO, { [KEY]: JSON.stringify([['a', 'first'], ...older, ['z', 'old']]) });
  await type(m, 'a', 'changed');
  await type(m, 'b', 'new');
  assert.deepEqual(kept()!.map(([id]) => id), [...older.slice(1).map(([id]) => id), 'z', 'a', 'b']);
});

/** The cards are drawn, and typing and sending work. */
async function works(m: Awaited<ReturnType<typeof now>>) {
  m.net.on('POST /api/questions/a/answer', () => ({ ok: true, changeId: null }));
  assert.equal(value(m, 'a'), '');
  await type(m, 'a', 'Blue');
  assert.equal(value(m, 'a'), 'Blue');
  await press(button(m, 'a', 'I answered it'));
  await m.settle();
  assert.deepEqual(m.posts(), [['/api/questions/a/answer', { choice: 'I answered it', text: 'Blue' }]]);
}

for (const [what, stored] of [
  ['text that is not JSON', '{'], ['null', 'null'], ['an object', '{"a":"Red"}'], ['a pair of the wrong shape', '[["a",5]]'],
  ['one good and one bad entry', '[["a","Red"],"b"]'],
]) {
  test(`damaged storage (${what}) counts as nothing kept`, async (t) => {
    await works(await now(t, TWO, { [KEY]: stored }));
  });
}

/** Puts a storage in place that refuses some of its calls, until the test ends. */
function refusing(t: TestContext, ...names: ('getItem' | 'setItem' | 'removeItem')[]) {
  const real = globalThis.localStorage;
  const refuse = () => { throw new Error('refused'); };
  Object.assign(globalThis, { localStorage: { ...real, ...Object.fromEntries(names.map((n) => [n, refuse])) } });
  t.after(() => { Object.assign(globalThis, { localStorage: real }); });
}

test('storage that throws draws the cards as usual, and typing and sending work', async (t) => {
  refusing(t, 'getItem', 'setItem', 'removeItem');
  await works(await now(t));
});

test('full storage does not leave an older copy behind', async (t) => {
  const m = await now(t, TWO, { [KEY]: JSON.stringify([['a', 'Old']]) });
  refusing(t, 'setItem');
  await type(m, 'a', 'Newer');
  assert.equal(value(m, 'a'), 'Newer');
  assert.equal(store.has(KEY), false);
});
