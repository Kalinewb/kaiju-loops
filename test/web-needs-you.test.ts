// The Needs you cards: what a card says in each mode, its buttons, what pressing them reports, and E-ink's pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, filled, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { OpenQuestion } from '../server/routes/questions.ts';

const { NeedsYou } = await import('../web/src/screens/now/NeedsYou.tsx');

const question = (id: string, more: Partial<OpenQuestion> = {}): OpenQuestion => ({
  id, kind: 'question', project: 'Notch', taskId: 'N-7', taskTitle: `Title of ${id}`, blocks: 'This task waits for your answer.',
  body: { tech: 'attempt cap reached after 3 counted attempts', plain: 'The engineers tried 3 times and did not get it working.' },
  choices: [{ label: 'Drop this task', action: 'drop' }, { label: 'Try again', action: 'retry', primary: true }], canDismiss: false, ...more,
});

async function needs(t: TestContext, questions: OpenQuestion[], opts: { mode?: Mode; saved?: Record<string, string>; width?: number } = {}) {
  const answered: [string, string][] = [];
  const dismissed: string[] = [];
  const m = await mount(t, () => createElement(NeedsYou, {
    questions, onAnswer: (id: string, choice: string) => answered.push([id, choice]), onDismiss: (id: string) => dismissed.push(id),
  }), { me: null, saved: opts.saved, width: opts.width });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }));
  return { ...m, answered, dismissed };
}
const buttons = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON');
const cards = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'ARTICLE');
const labels = (box: Node_) => buttons(box).map((b) => b.textContent).filter((l) => !/technical detail|plain wording/.test(l));

test('the heading counts the questions, and says so when nothing needs you', async (t) => {
  const m = await needs(t, []);
  assert.equal(m.view(), 'Needs you (0)Nothing needs you.');
});

test('Simple: the project, the task and the plain wording, with the technical one only when asked for', async (t) => {
  const m = await needs(t, [question('a')]);
  assert.match(m.view(), /^Needs you \(1\)/);
  assert.match(m.view(), /Question · Notch/);
  assert.match(m.view(), /Title of a/);
  assert.match(m.view(), /The engineers tried 3 times/);
  assert.match(m.view(), /This task waits for your answer\./);
  for (const hidden of ['N-7', 'attempt cap']) assert.equal(m.view().includes(hidden), false, hidden);
  await press(byText(m.box, 'button', 'Show technical detail'));
  assert.match(m.view(), /attempt cap reached/);
});

test('Advanced: the task id and the technical wording, with the plain one only when asked for', async (t) => {
  const m = await needs(t, [question('a')], { mode: 'advanced' });
  assert.match(m.view(), /Question · Notch · N-7/);
  assert.match(m.view(), /attempt cap reached/);
  assert.equal(m.view().includes('The engineers tried'), false);
  await press(byText(m.box, 'button', 'Show plain wording'));
  assert.match(m.view(), /The engineers tried/);
});

test('each card has one filled button, the suggested answer first, and reports what was pressed without asking', async (t) => {
  const m = await needs(t, [question('a'), question('b', { kind: 'out_of_reach', taskId: null, taskTitle: null, choices: [{ label: 'Change address', action: 'address' }], canDismiss: true })]);
  const [a, b] = cards(m.box);
  assert.deepEqual(labels(a), ['Try again', 'Drop this task']);
  assert.deepEqual(labels(b), ['Change address', 'Dismiss']);
  assert.match(b.textContent, /Out of reach · Notch/);
  for (const card of [a, b]) assert.equal(filled(card).length, 1);
  assert.equal(filled(a)[0].textContent, 'Try again');
  await press(byText(a, 'button', 'Drop this task'));
  await press(byText(b, 'button', 'Dismiss'));
  assert.deepEqual(m.answered, [['a', 'Drop this task']]);
  assert.deepEqual(m.dismissed, ['b']);
  assert.equal(dialogs(m.box).length, 0);
});

test('an answer that already dismisses gets no second Dismiss button', async (t) => {
  const m = await needs(t, [question('a', { choices: [{ label: 'Create them', action: 'create', primary: true }, { label: 'Not now', action: 'dismiss' }], canDismiss: true })]);
  assert.deepEqual(labels(m.box), ['Create them', 'Not now']);
  await press(byText(m.box, 'button', 'Not now'));
  assert.deepEqual(m.answered, [['a', 'Not now']]);
});

test('at most three answers show until "Show all"', async (t) => {
  const choices = ['One', 'Two', 'Three', 'Four'].map((label) => ({ label, action: label }));
  const m = await needs(t, [question('a', { choices, canDismiss: true })]);
  assert.deepEqual(labels(m.box), ['One', 'Two', 'Three', 'Show all']);
  assert.equal(filled(m.box).length, 1);
  await press(byText(m.box, 'button', 'Show all'));
  assert.deepEqual(labels(m.box), ['One', 'Two', 'Three', 'Four', 'Dismiss']);
  assert.equal(filled(m.box).length, 1);
});

test('every button is at least 44 px and full width on a phone', async (t) => {
  const m = await needs(t, [question('a')], { width: 390 });
  for (const b of buttons(m.box)) assert.match(b.attributes.class, /\bmin-h-target\b/);
  for (const label of ['Try again', 'Drop this task']) assert.match(byText(m.box, 'button', label)!.attributes.class, /max-\[47\.5rem\]:w-full/);
});

test('E-ink: the cards are paged instead of scrolled', async (t) => {
  const m = await needs(t, ['a', 'b', 'c', 'd'].map((id) => question(id)), { saved: { 'vibmngr-appearance': 'eink' } });
  assert.equal(cards(m.box).length, 3);
  assert.match(m.view(), /Page 1 of 2/);
  await press(byText(m.box, 'button', 'Next page'));
  assert.equal(cards(m.box).length, 1);
  await press(byText(m.box, 'button', 'Try again'));
  assert.deepEqual(m.answered, [['d', 'Try again']]);
});
