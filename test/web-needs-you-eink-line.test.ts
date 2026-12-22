// Each question on Needs you carries data-state="needs", so E-ink draws it with the dotted line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { outsideLayers } from './helpers/css.ts';
import type { OpenQuestion } from '../server/routes/questions.ts';

const { NeedsYou } = await import('../web/src/screens/now/NeedsYou.tsx');

const question = (id: string): OpenQuestion => ({
  id, kind: 'question', project: 'Notch', taskId: 'N-7', taskTitle: `Title of ${id}`, blocks: 'This task waits for your answer.',
  body: { tech: 'attempt cap reached', plain: 'The engineers did not get it working.' },
  choices: [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }], canDismiss: false,
});
const nodes = (box: Node_) => box.all() as Node_[];

test('two questions draw two cards, each with data-state needs', async (t) => {
  const m = await mount(t, () => createElement(NeedsYou, { questions: [question('a'), question('b')], onAnswer() {}, onDismiss() {} }), { me: null });
  const cards = nodes(m.box).filter((n) => n.nodeName === 'ARTICLE');
  assert.equal(cards.length, 2);
  for (const c of cards) assert.equal(c.attributes['data-state'], 'needs');
});

test('with no question there is no data-state node', async (t) => {
  const m = await mount(t, () => createElement(NeedsYou, { questions: [], onAnswer() {}, onDismiss() {} }), { me: null });
  assert.equal(nodes(m.box).filter((n) => n.attributes['data-state'] !== undefined).length, 0);
});

test('the needs rule in the css is still dotted', () => {
  const free = outsideLayers(readFileSync(new URL('../web/src/styles/index.css', import.meta.url), 'utf8'));
  const body = /\.t-eink \[data-state="needs"\]\s*\{([^}]*)\}/.exec(free)?.[1] ?? '';
  assert.match(body, /border-style:\s*dotted/);
});

test('the card keeps its buttons: the first answer reports the id and the label', async (t) => {
  const answered: [string, string][] = [];
  const m = await mount(t, () => createElement(NeedsYou, { questions: [question('a')], onAnswer: (id: string, c: string) => answered.push([id, c]), onDismiss() {} }), { me: null });
  const first = nodes(m.box).find((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Try again');
  await press(first);
  assert.deepEqual(answered, [['a', 'Try again']]);
});
