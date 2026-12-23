// "How a task is handled" at /how: the eight steps are one joined line, one column until all eight fit side by side.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createMemoryRouter } from 'react-router-dom';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { TASK_STEPS } from '../shared/task-flow.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const classes = (n: Node_) => n.attributes.class.split(/\s+/);
/** The width prefix of a class, or '' when it holds at every width. */
const prefix = (name: string) => name.slice(0, name.lastIndexOf(':') + 1);

async function lists(t: TestContext) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/how'] }), children: createElement(App) }));
  const page = find(m.box, (n) => n.nodeName === 'MAIN')!;
  const steps = all(page, 'OL')[0];
  const items = all(steps, 'LI');
  assert.equal(items.length, TASK_STEPS.length);
  // The joining lines are the empty spans; a step's name and line have words in them.
  const lines = items.map((li) => all(li, 'SPAN').filter((s) => s.textContent === ''));
  return { steps, lines, ways: all(page, 'UL')[0] };
}

test('each step after the first has one joining line, hidden from screen readers', async (t) => {
  const { lines } = await lists(t);
  assert.deepEqual(lines.map((l) => l.length), [0, 1, 1, 1, 1, 1, 1, 1]);
  for (const line of lines.flat()) assert.equal(line.attributes['aria-hidden'], 'true');
});

test('the joining lines turn at the one width where the steps get their eight columns', async (t) => {
  const { steps, lines } = await lists(t);
  const columns = classes(steps).filter((c) => /(^|:)grid-cols-/.test(c));
  assert.equal(columns.length, 1);
  assert.match(columns[0], /:grid-cols-8$/);
  for (const line of lines.flat()) {
    assert.deepEqual([...new Set(classes(line).map(prefix).filter(Boolean))], [prefix(columns[0])]);
  }
});

test('the list of steps has no four-column layout', async (t) => {
  const { steps } = await lists(t);
  assert.doesNotMatch(steps.attributes.class, /grid-cols-4/);
});

test('the ways back have three columns from wide on', async (t) => {
  const { ways } = await lists(t);
  assert.deepEqual(classes(ways).filter((c) => /(^|:)grid-cols-/.test(c)), ['wide:grid-cols-3', 'min-[80rem]:grid-cols-8']);
});
