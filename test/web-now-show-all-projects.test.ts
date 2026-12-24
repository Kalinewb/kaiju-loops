// The line on Now that says how many things wait in other projects has a button beside it that shows all projects. The
// keyboard then goes to the heading "Needs you", since the pressed button is gone.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, find, json, mount, press } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { NeedsYou } = await import('../web/src/screens/now/NeedsYou.tsx');
const { setScope, SCOPE_KEY } = await import('../web/src/lib/scope.ts');

const none = { tech: 'none', plain: 'None.' };
const board: NowAnswer = {
  projects: 3, since: 0, cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};

const ask = (id: string, projectId: string): OpenQuestion => ({
  id, kind: 'question', project: projectId, projectId, taskId: null,
  taskTitle: `Question ${id}`, blocks: null, body: { tech: id, plain: id }, choices: [], canDismiss: true,
});
const all = [ask('a1', 'A'), ask('b1', 'B'), ask('c1', 'C')];

async function now(t: TestContext, chosen: string | null, questions: OpenQuestion[] = all) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  let wrapped = false;
  const m = await mount(t, () => {
    // The project list and the questions must be there from the first read, or the choice falls back to 'all'.
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url === '/api/projects') return json(200, { projects: ['A', 'B', 'C', 'D'].map((id) => ({ id, values: { name: id } })) });
        if (url === '/api/questions') { await inner(url as never, init); return json(200, { questions }); }
        if (url.startsWith('/api/now?')) return json(200, board);
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(RouterProvider, { router });
  }, chosen ? { saved: { [SCOPE_KEY]: chosen } } : {});
  await m.settle();
  const choose = async (id: string) => { await act(async () => setScope(id)); await m.settle(); };
  const reads = () => m.net.sent.filter((s) => s.path === '/api/questions').length;
  const button = () => byText(m.box, 'button', 'Show all projects');
  const heading = () => find(m.box, (n) => n.nodeName === 'H2' && n.textContent.startsWith('Needs you'))!;
  const pressAll = async () => { await press(button()); await m.settle(); };
  return { ...m, choose, reads, button, heading, pressAll };
}

const focused = () => (document as unknown as { activeElement: unknown }).activeElement;

test('the button stands beside the line, only when something is hidden', async (t) => {
  const m = await now(t, 'A');
  assert.ok(m.button(), m.view());
  assert.match(m.view(), /2 more things wait for you in other projects\.\s*Show all projects/);
  await m.choose('all');
  assert.equal(m.button(), undefined);
});

test('no button when the chosen project hides nothing', async (t) => {
  const m = await now(t, 'A', [ask('a1', 'A')]);
  assert.equal(m.button(), undefined);
});

test('no button with all projects chosen', async (t) => {
  assert.equal((await now(t, null)).button(), undefined);
});

test('without a callback only the line is drawn', async (t) => {
  const m = await mount(t, () => createElement(NeedsYou, { questions: [], hidden: 2, onAnswer: () => {}, onDismiss: () => {} }));
  assert.ok(m.view().includes('2 more things wait for you in other projects.'), m.view());
  assert.equal(byText(m.box, 'button', 'Show all projects'), undefined);
});

test('a press shows every question, keeps the choice and gives the heading the keyboard, without reading the questions again', async (t) => {
  const m = await now(t, 'A');
  const before = m.reads();
  await m.pressAll();
  for (const q of all) assert.ok(m.view().includes(`Question ${q.id}`), m.view());
  assert.ok(m.view().includes('Needs you (3)'), m.view());
  assert.ok(m.view().includes('3 things wait for you'), m.view());
  assert.equal(localStorage.getItem(SCOPE_KEY), 'all');
  assert.equal(m.button(), undefined);
  assert.equal(m.reads(), before);
  assert.equal(focused(), m.heading());
  assert.equal(m.heading().tabIndex, -1);
});

test('the heading gets the keyboard also when all projects were already read', async (t) => {
  const m = await now(t, null);
  await m.choose('A');
  await m.pressAll();
  assert.equal(focused(), m.heading());
});

test('a change of project made elsewhere does not move the keyboard', async (t) => {
  const m = await now(t, 'A');
  await m.choose('all');
  assert.notEqual(focused(), m.heading());
  await m.choose('B');
  await m.choose('all');
  assert.notEqual(focused(), m.heading());
});

test('it is there under an empty list too, as a 44 px button and without a dialog', async (t) => {
  const m = await now(t, 'D');
  assert.ok(m.view().includes('Needs you (0)'), m.view());
  assert.ok(String(m.button()!.attributes.class).split(' ').includes('min-h-target'));
  assert.equal(dialogs(m.box).length, 0);
  await m.pressAll();
  assert.ok(m.view().includes('Needs you (3)'), m.view());
  assert.equal(focused(), m.heading());
  assert.equal(dialogs(m.box).length, 0);
});
