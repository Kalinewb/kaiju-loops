// The note of an answer on Now: when nothing follows from it, the message says so after what was answered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, mount, press } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const none = { tech: 'none', plain: 'None.' };
const board: NowAnswer = {
  projects: 1, since: midnight(), cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const question: OpenQuestion = {
  id: 'q1', kind: 'question', project: 'Northwind Shop', taskId: null, taskTitle: null, blocks: 'The three pages wait for your answer.',
  body: { tech: 'sample decision', plain: 'Should the team make all three?' },
  choices: [{ label: 'Make all three', action: 'yes', primary: true }], canDismiss: true,
};
const note = { tech: 'no job follows', plain: 'This was an example question. No team works on this sample project, so nothing more happens.' };

/** Presses the answer on Now and returns the screen after the server replied with `reply`. */
async function answered(t: TestContext, reply: object) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/questions', () => ({ questions: [question] }));
  m.net.on('POST /api/questions/q1/answer', () => reply);
  openStream();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'questions' }) }); });
  await m.settle();
  await press(byText(m.box, 'button', 'Make all three'));
  await m.settle();
  return m;
}

test('a note is shown after what was answered, with Undo', async (t) => {
  const m = await answered(t, { ok: true, changeId: 'c1', note });
  assert.ok(m.view().includes(`Answered: Make all three. ${note.plain}`), m.view());
  assert.ok(byText(m.box, 'button', 'Undo'));
});

test('a reply without a note shows only what was answered', async (t) => {
  const m = await answered(t, { ok: true, changeId: 'c1' });
  assert.match(m.view(), /Answered: Make all three\./);
  assert.equal(m.view().includes('example question'), false);
  assert.ok(byText(m.box, 'button', 'Undo'));
});
