// Now is short: Ask, the figures and the team's moves are folded away until wanted, and stay as they were left while the
// screen reads new data. What needs the owner, what is broken and the board are never folded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, mount, press, props, resize } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { assertBefore } from './helpers/text-order.ts';
import { APPEARANCES } from '../shared/api.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const RED = 'Notch: the tests fail on its main line.';
const FOLDS = ['Ask', 'Figures', "Team's moves"];

const seeded = (moves: number): NowAnswer => ({
  projects: 1, since: midnight(),
  cards: [{ id: 'N-1', stage: 'building', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') }],
  red: [{ projectName: 'Notch', status: w('main line red', RED), why: w('repair N-9', 'A repair is on its way.') }],
  stopped: [{ id: 'N-2', title: 'Stand-in bar', projectName: 'Notch', status: w('held', 'You stopped it.') }],
  figures: { atWork: 0, engineers: 4, idle: w('no ready task', 'No task is ready to be built.'), tests: { count: 0, cause: w('-', '-') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 0 },
  moves: Array.from({ length: moves }, (_, i) => ({ at: midnight() + i, text: w(`N-${i} merged`, `Move number ${i}.`) })),
});

const question: OpenQuestion = {
  id: 'q1', kind: 'question', project: 'Notch', taskId: null, taskTitle: 'Sync', blocks: null,
  body: w('attempt cap reached', 'The engineers did not get it working.'),
  choices: [{ label: 'Try again', action: 'retry', primary: true }], canDismiss: true,
};

async function now(t: TestContext, o: { width?: number; appearance?: string } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const saved = o.appearance ? { 'vibmngr-appearance': o.appearance } : undefined;
  const m = await mount(t, () => createElement(RouterProvider, { router }), { width: o.width, saved });
  let answer = seeded(2);
  m.net.on(`GET /api/now?since=${midnight()}`, () => answer);
  m.net.on('GET /api/questions', () => ({ questions: [question] }));
  openStream();
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  /** The server says something changed, and the screen reads it. */
  const refresh = async (next: NowAnswer = answer) => {
    answer = next;
    // In E-ink nothing is read by itself, so there the read is the one "Update now" makes.
    if (o.appearance === 'eink') await act(async () => refreshAll());
    else for (const topic of ['tasks', 'questions', 'events']) await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic }) }); });
    await m.settle();
  };
  await refresh();
  return { ...m, refresh };
}

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const summary = (fold: Node_) => fold.childNodes[0] as Node_;
const titleOf = (fold: Node_) => find(summary(fold), (n) => n.nodeName === 'H2')!.textContent;
const fold = (box: Node_, title: string) => all(box, 'DETAILS').find((d) => titleOf(d) === title)!;
const isOpen = (d: Node_) => 'open' in d.attributes;
/** What the browser itself does when a summary is pressed, by pointer, Enter or Space. */
async function toggle(d: Node_) {
  await press(summary(d));
  if (isOpen(d)) delete d.attributes.open;
  else d.attributes.open = '';
}

for (const width of [1200, 390]) {
  test(`${width}px: Ask, the figures and the team's moves are folds, closed at first, each with its own content`, async (t) => {
    const m = await now(t, { width });
    const folds = all(m.box, 'DETAILS');
    assert.deepEqual(folds.map(titleOf), FOLDS);
    for (const d of folds) {
      assert.equal(summary(d).nodeName, 'SUMMARY', 'the summary comes first, so the keyboard and a press open it');
      assert.equal(isOpen(d), false, `${titleOf(d)} is closed`);
      assert.equal(props(d).open, undefined, 'the browser keeps whether it is open');
    }
    assert.ok(byText(fold(m.box, 'Ask'), 'button', 'Send'));
    assert.match(fold(m.box, 'Figures').textContent, /Engineers at work 0 of 4/);
    assert.match(fold(m.box, "Team's moves").textContent, /Move number 1\./);
    for (const title of FOLDS) assert.equal(all(m.box, 'H2').filter((h) => h.textContent === title).length, 1, `one "${title}" heading`);
  });

  test(`${width}px: Needs you, the failing main line, stopped work and the board are not folded and keep their order`, async (t) => {
    const m = await now(t, { width });
    const folded = all(m.box, 'DETAILS').map((d) => d.textContent).join(' ');
    for (const shown of ['Needs you (1)', 'The engineers did not get it working.', RED, 'Stopped by you', 'Now playing', 'Building']) {
      assert.ok(m.view().includes(shown), `${shown} is on the screen`);
      assert.equal(folded.includes(shown), false, `${shown} is not inside a fold`);
    }
    const [first, second] = width < 760 ? ['Needs you (1)', RED] : [RED, 'Needs you (1)'];
    assertBefore(m.view(), first, second);
    assertBefore(m.view(), second, 'Stopped by you');
    assertBefore(m.view(), 'Stopped by you', 'Building');
    assertBefore(m.view(), 'Building', 'Engineers at work');
  });
}

test('a press opens one fold and another closes it, and the others stay closed', async (t) => {
  const m = await now(t);
  await toggle(fold(m.box, 'Figures'));
  assert.deepEqual(all(m.box, 'DETAILS').map(isOpen), [false, true, false]);
  await toggle(fold(m.box, 'Figures'));
  assert.deepEqual(all(m.box, 'DETAILS').map(isOpen), [false, false, false]);
});

test('an open fold stays open while new data is read, and its content and count move on', async (t) => {
  const m = await now(t);
  const ask = fold(m.box, 'Ask');
  const moves = fold(m.box, "Team's moves");
  assert.equal(summary(moves).textContent, "Team's moves 2");
  await toggle(ask);
  await toggle(moves);
  await m.refresh(seeded(3));
  assert.equal(fold(m.box, 'Ask'), ask, 'the same element, not a new closed one');
  assert.equal(fold(m.box, "Team's moves"), moves);
  assert.deepEqual(all(m.box, 'DETAILS').map(isOpen), [true, false, true]);
  assert.equal(summary(moves).textContent, "Team's moves 3");
  assert.match(moves.textContent, /Move number 2\./);
});

test('turning the phone keeps a fold open', async (t) => {
  const m = await now(t, { width: 390 });
  const figures = fold(m.box, 'Figures');
  await toggle(figures);
  await resize(1200); await m.settle();
  assert.equal(fold(m.box, 'Figures'), figures);
  assert.equal(isOpen(figures), true);
});

test('every appearance draws the folds from tokens, at least 44 px high, with no motion of their own', async (t) => {
  for (const appearance of APPEARANCES) {
    await t.test(appearance, async (t) => {
      const m = await now(t, { appearance });
      assert.deepEqual(all(m.box, 'DETAILS').map(titleOf), FOLDS);
      for (const d of all(m.box, 'DETAILS')) {
        const style = String(props(summary(d)).className);
        assert.match(style, /(^| )min-h-target( |$)/);
        assert.doesNotMatch(style, /enter-|animate|transition|#|rgb|(^| )(flex|block|list-none)( |$)/, 'no motion, no raw colour, and the open and closed marker stays');
      }
    });
  }
});
