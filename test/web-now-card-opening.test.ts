// A pressed card (or "Open" of a task that could not be shaped) opens its panel at once and says the task is being read.
// While an answer is held back `m.settle()` never returns, so these tests wait with a short timer instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, fireWindow, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const waiting = w('waiting to start', 'Waiting for its turn.');
const board: NowAnswer = {
  projects: 1, since: midnight(), red: [], moves: [],
  cards: [
    { id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: waiting },
    { id: 'N-3', stage: 'ready', priority: 'low', title: 'Keyboard cursor', projectName: 'Notch', status: waiting },
  ],
  unshaped: [{ id: 'N-2', title: 'Show the battery', projectName: 'Notch', status: w('triage stopped', 'It has stopped asking.') }],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const detail = (id: string, title: string, more: Partial<TaskDetail> = {}): TaskDetail => ({
  id, stage: 'ready', priority: 'high', title, projectName: 'Notch', status: waiting, attempts: [],
  assignees: [{ value: 'auto', label: w('Automatic', 'Automatic (the lead decides)') }, { value: 'me', label: w('Me', 'Me') }],
  assigned: 'auto', reason: w('not assigned yet', 'Nobody has this task yet.'), ...more,
});

const pause = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
/** An answer the test gives when it chooses to. */
function held() {
  let give!: (r: Response | object) => void;
  const answer = new Promise<Response | object>((r) => { give = r; });
  return { answer, give: async (r: Response | object) => { give(r); await pause(); } };
}

async function open(t: TestContext) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  const hold = (id: string) => { const h = held(); m.net.routes.set(`GET /api/tasks/${id}`, () => h.answer); return h; };
  return { ...m, hold };
}
const card = (m: { box: Node_ }, title: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(title))!;
const focused = () => (globalThis as any).document.activeElement as Node_;
const buttons = (p: Node_) => (p.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON').map((n) => n.textContent.trim());
const only = (m: { box: Node_ }) => { assert.equal(dialogs(m.box).length, 1); return dialogs(m.box)[0]!; };
const closeButton = (m: { box: Node_ }) => byText(only(m), 'button', 'Close');
const escape = () => act(async () => { fireWindow('keydown', { key: 'Escape', repeat: false, isComposing: false, stopPropagation() {}, preventDefault() {} }); });

test('a press opens the panel at once with the title and "Loading this task…", and the answer fills that same panel', async (t) => {
  const m = await open(t);
  const read = m.hold('N-1');
  await press(card(m, 'Now playing')); await pause();
  const p = only(m);
  assert.equal(p.attributes['aria-label'], 'Now playing');
  assert.match(p.textContent, /Loading this task…/);
  assert.deepEqual(buttons(p), ['Close']);
  assert.equal((p.all() as Node_[]).some((n) => n.nodeName === 'SELECT'), false);
  assert.ok(p.contains(focused()), 'the keyboard is in the panel');
  const at = closeButton(m)!;
  await act(async () => { at.focus(); });
  await read.give(detail('N-1', 'Now playing'));
  assert.equal(only(m), p, 'the same dialog');
  assert.equal(focused(), at, 'the keyboard was not moved');
  assert.doesNotMatch(p.textContent, /Loading/);
  assert.match(p.textContent, /Waiting for its turn\./);
  for (const label of ['Give a hint', 'Move to top']) assert.ok(byText(p, 'button', label), label);
});

test('Close and Escape work while it loads, give the keyboard back to the card, and the late answer opens nothing', async (t) => {
  const m = await open(t);
  // A different card each way, so each press has something still to read.
  for (const [id, title, leave] of [['N-1', 'Now playing', () => press(closeButton(m))], ['N-3', 'Keyboard cursor', escape]] as const) {
    const read = m.hold(id);
    const c = card(m, title);
    await press(c); await pause();
    assert.equal(dialogs(m.box).length, 1);
    await leave(); await pause();
    assert.equal(dialogs(m.box).length, 0);
    assert.equal(focused(), c);
    await read.give(detail(id, title));
    assert.equal(dialogs(m.box).length, 0);
  }
});

test('another card pressed after a close shows its own title, also when the first answer comes first', async (t) => {
  const m = await open(t);
  const first = m.hold('N-1');
  const second = m.hold('N-3');
  await press(card(m, 'Now playing')); await pause();
  await press(closeButton(m)); await pause();
  await press(card(m, 'Keyboard cursor')); await pause();
  assert.equal(only(m).attributes['aria-label'], 'Keyboard cursor');
  await first.give(detail('N-1', 'Now playing'));
  assert.equal(only(m).attributes['aria-label'], 'Keyboard cursor');
  assert.match(only(m).textContent, /Loading this task…/);
  assert.doesNotMatch(only(m).textContent, /Now playing/);
  await second.give(detail('N-3', 'Keyboard cursor'));
  assert.equal(only(m).attributes['aria-label'], 'Keyboard cursor');
  assert.doesNotMatch(only(m).textContent, /Loading|Now playing/);
});

test('a first read that is refused says the reason and leaves no panel', async (t) => {
  const m = await open(t);
  const read = m.hold('N-1');
  await press(card(m, 'Now playing')); await pause();
  await read.give(json(404, { error: 'That task is not there any more.' }));
  await m.settle();
  assert.equal(dialogs(m.box).length, 0);
  assert.match(m.view(), /That task is not there any more\./);
});

test('a read that failed after its panel was closed does not close the next press on that card', async (t) => {
  const m = await open(t);
  const failed = m.hold('N-1');
  await press(card(m, 'Now playing')); await pause();
  await press(closeButton(m)); await pause();
  await failed.give(json(404, { error: 'That task is not there any more.' }));
  const again = m.hold('N-1');
  await press(card(m, 'Now playing')); await pause();
  assert.match(only(m).textContent, /Loading this task…/);
  await again.give(detail('N-1', 'Now playing'));
  assert.match(only(m).textContent, /Waiting for its turn\./);
});

test('"Open" of a task that could not be shaped opens at once in the same way, and its panel has what the text names', async (t) => {
  const m = await open(t);
  const read = m.hold('N-2');
  const button = byText(m.box, 'button', 'Open')!;
  await press(button); await pause();
  const p = only(m);
  assert.equal(p.attributes['aria-label'], 'Show the battery');
  assert.match(p.textContent, /Loading this task…/);
  assert.deepEqual(buttons(p), ['Close']);
  await read.give(detail('N-2', 'Show the battery', { stage: 'triage' }));
  assert.equal(only(m), p);
  assert.ok(byText(p, 'button', 'Give a hint'));
  assert.match(p.textContent, /Assigned to/);
  assert.ok((p.all() as Node_[]).some((n) => n.nodeName === 'OPTION' && n.textContent === 'Me'));
  await press(closeButton(m)); await pause();
  assert.equal(focused(), button);
});

test('the plain words for a task that could not be shaped name what is on its panel', () => {
  for (const code of ['triage_stopped', 'triage_machine_stopped'] as const) {
    for (const params of [{}, { n: 3 }]) {
      const { plain } = words(code, params);
      for (const named of ['"Give a hint"', '"Me"', '"Assigned to"']) assert.ok(plain.includes(named), `${code}: ${named}`);
      assert.doesNotMatch(plain, /by hand/);
    }
  }
});
