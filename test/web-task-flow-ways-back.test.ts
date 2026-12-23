// "How a task is handled" at /how: from 80rem on, each way back stands under the steps and has an arrow to its step.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createMemoryRouter } from 'react-router-dom';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { TASK_STEPS, TASK_WAYS_BACK } from '../shared/task-flow.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');

const WIDE = 'min-[80rem]:';
const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const classes = (n: Node_) => n.attributes.class.split(/\s+/);

async function ways(t: TestContext) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/how'] }), children: createElement(App) }));
  const list = all(find(m.box, (n) => n.nodeName === 'MAIN')!, 'UL')[0];
  const items = all(list, 'LI');
  assert.equal(items.length, TASK_WAYS_BACK.length);
  return { list, items, lines: items.map((li) => all(li, 'SPAN').filter((s) => s.textContent === '')) };
}

// The page in numbers, to follow the lines: 16 px to the rem, 1 px borders, eight columns of 140 px with 16 px between.
const REM = 16, BW = 1, COL = 140, GAP = REM;
/** The left edge of a column (1 to 8), and its middle. */
const left = (column: number) => (column - 1) * (COL + GAP);
const middle = (column: number) => left(column) + COL / 2;

/** The one value of a class such as `left-[...]` in px; `%` is of `whole`, `--back-gap` is `backGap`. */
function size(node: Node_, name: string, whole: number, backGap: number): number | undefined {
  const found = classes(node).map((c) => new RegExp(`^(-?)${name}-\\[calc\\((.*)\\)\\]$`).exec(c)).find(Boolean);
  if (!found) return undefined;
  const sum = found[2].replaceAll('var(--back-gap)', String(backGap)).replaceAll('var(--bw)', String(BW))
    .replace(/([\d.]+)rem/g, (_, n) => String(Number(n) * REM)).replace(/([\d.]+)%/g, (_, n) => String(Number(n) / 100 * whole));
  assert.match(sum, /^[\d.+\-*/ ]+$/);
  return (found[1] ? -1 : 1) * Number(new Function(`return ${sum};`)());
}

const startColumn = (li: Node_) => Number(classes(li).map((c) => /^min-\[80rem\]:col-start-(\d)$/.exec(c)).find(Boolean)![1]);
const backGap = (list: Node_) => Number(classes(list).map((c) => /^min-\[80rem\]:\[--back-gap:([\d.]+)rem\]$/.exec(c)).find(Boolean)![1]) * REM;

/** A line's edges on the page: x from the grid's left edge, y from the top of the boxes (up is negative). */
function edges(li: Node_, line: Node_, gap: number) {
  const outer = 2 * COL + GAP, inner = outer - 2 * BW;
  const origin = left(startColumn(li)) + BW; // percentages and offsets count from inside the box's border
  const width = size(line, 'w', inner, gap) ?? (classes(line).includes('size-2') ? REM / 2 : BW);
  const fromLeft = size(line, 'left', inner, gap);
  const x = fromLeft !== undefined ? origin + fromLeft : origin + inner - size(line, 'right', inner, gap)! - width;
  return { x, right: x + width, top: BW + size(line, 'top', inner, gap)!, height: size(line, 'h', inner, gap) };
}

test('each way back has its line, hidden from screen readers and without text', async (t) => {
  const { lines } = await ways(t);
  // A line and its arrow head; the third way has only the line that joins the second's arrow.
  assert.deepEqual(lines.map((l) => l.length), [2, 1, 2]);
  for (const line of lines.flat()) {
    assert.equal(line.attributes['aria-hidden'], 'true');
    assert.equal(line.textContent, '');
    assert.ok(classes(line).includes('border-field'));
  }
});

test('every line is hidden below 80rem and drawn from 80rem on, with the list laid out like the steps', async (t) => {
  const { list, items, lines } = await ways(t);
  for (const line of lines.flat()) {
    assert.ok(classes(line).includes('hidden'));
    assert.ok(classes(line).includes(`${WIDE}block`));
  }
  for (const name of ['gap-4', `${WIDE}grid-cols-8`, `${WIDE}mt-(--back-gap)`]) assert.ok(classes(list).includes(name), name);
  // Below 80rem no box is placed by column.
  for (const c of items.flatMap(classes)) if (/(col|row)-(start|span)-/.test(c)) assert.ok(c.startsWith(WIDE), c);
});

test('each box stands under its two columns, and its arrow goes to the step in its "Returns to" words', async (t) => {
  const { list, items, lines } = await ways(t);
  const gap = backGap(list);
  assert.deepEqual(items.map(startColumn), [4, 6, 2]);
  for (const li of items) for (const name of [`${WIDE}col-span-2`, `${WIDE}row-start-1`]) assert.ok(classes(li).includes(name), name);
  const column = (to: string) => TASK_STEPS.findIndex((s) => s.name === to) + 1;

  // The first and third ways: straight up from the middle of the step's column, over the whole gap, with a head on it.
  for (const i of [0, 2]) {
    const x = middle(column(TASK_WAYS_BACK[i].to));
    const [up, head] = lines[i].map((line) => edges(items[i], line, gap));
    assert.equal((up.x + up.right) / 2, x, TASK_WAYS_BACK[i].text);
    assert.equal(up.top, -gap);
    assert.ok(up.top + up.height! >= 0, 'reaches its box');
    assert.equal((head.x + head.right) / 2, x);
    assert.ok(head.top >= -gap && head.top < -gap + 4, 'the head is at the step');
  }
  // The second way: up half the gap from column 6, then left to the arrow that goes into its step.
  const elbow = edges(items[1], lines[1][0], gap);
  assert.equal(elbow.right - BW / 2, middle(6));
  assert.equal(elbow.x + BW / 2, middle(column(TASK_WAYS_BACK[1].to)));
  assert.equal(TASK_WAYS_BACK[1].to, TASK_WAYS_BACK[0].to);
  assert.equal(elbow.top, -gap / 2);
  assert.ok(elbow.top + elbow.height! >= 0, 'reaches its box');
});

test('the text of each box is unchanged', async (t) => {
  const { items } = await ways(t);
  assert.deepEqual(items.map((li) => li.textContent), [
    'Failed: back to Build with what failed, up to 3 timesReturns to Build (Engineer)',
    'Still failing: a stronger model, then split it, then it Needs youReturns to Build (Engineer)',
    'Unclear or risky: Needs you (a question with buttons)Returns to Queue',
  ]);
});
