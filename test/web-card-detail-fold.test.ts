// A task's panel folds its earlier attempts away under one line with their number, so that who has the task and what can
// be done stay in sight. It stays as the owner left it while the same task is read again, and another task starts closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';

const { Detail } = await import('../web/src/screens/now/Detail.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

test.afterEach(() => resetAppearance());

const attempts = (n: number) => Array.from({ length: n }, (_, i) => ({
  n: i + 1, text: { tech: `Attempt ${i + 1} · exit 1`, plain: `Attempt ${i + 1} · tests failed` },
}));

const task = (count: number, id = 'N-1'): TaskDetail => ({
  id, stage: 'tests', priority: 'high', title: 'Make the tests pass', projectName: 'Shop',
  status: { tech: 'checks queued', plain: 'Waiting for the tests' },
  attempts: attempts(count),
  assignees: [{ value: 'auto', label: { tech: 'Automatic', plain: 'Automatic' } }],
  assigned: 'auto', reason: { tech: 'no failures', plain: 'The lead decides.' },
});

/** Mounts the panel. `show` draws it again with other data, as a live read does. */
async function panel(t: TestContext, first: TaskDetail, o: { mode?: Mode; appearance?: string } = {}) {
  let value = first;
  let redraw = () => {};
  const { useState } = await import('react');
  function Live() {
    const [, set] = useState(0);
    redraw = () => set((n) => n + 1);
    return createElement(Detail, { task: value, onClose: () => {} });
  }
  const m = await mount(t, () => createElement(Live), { me: null, saved: o.appearance ? { 'vibmngr-appearance': o.appearance } : undefined });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  return { ...m, async show(next: TaskDetail) { value = next; await act(async () => redraw()); } };
}

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const folds = (box: Node_) => all(box, 'DETAILS');
const summary = (d: Node_) => d.childNodes[0] as Node_;
const titleOf = (d: Node_) => summary(d).textContent;
const isOpen = (d: Node_) => 'open' in d.attributes;
const rows = (d: Node_) => all(d, 'LI').map((n) => n.textContent);
/** What the browser itself does when a summary is pressed, by pointer, Enter or Space. */
async function toggle(d: Node_) {
  await press(summary(d));
  if (isOpen(d)) delete d.attributes.open;
  else d.attributes.open = '';
}

test('three attempts: one closed dropdown titled with their number, at least 44 px high', async (t) => {
  const m = await panel(t, task(3));
  assert.equal(folds(m.box).length, 1);
  const d = folds(m.box)[0]!;
  assert.equal(isOpen(d), false);
  assert.equal(props(d).open, undefined, 'the browser keeps whether it is open');
  assert.equal(summary(d).nodeName, 'SUMMARY');
  assert.equal(titleOf(d), 'Attempts 3');
  assert.match(String(props(summary(d)).className), /(^| )min-h-target( |$)/);
  assert.ok(find(d, (n) => n.nodeName === 'H2' && n.textContent === 'Attempts'));
});

for (const [mode, wording] of [['simple', 'tests failed'], ['advanced', 'exit 1']] as const) {
  test(`opened, it lists all three in the ${mode} wording`, async (t) => {
    const m = await panel(t, task(3), { mode });
    const d = folds(m.box)[0]!;
    await toggle(d);
    assert.equal(isOpen(d), true);
    assert.deepEqual(rows(d), [1, 2, 3].map((n) => `Attempt ${n} · ${wording}`));
  });
}

test('it stays open when the same task is drawn again with a fourth attempt', async (t) => {
  const m = await panel(t, task(3));
  const d = folds(m.box)[0]!;
  await toggle(d);
  await m.show(task(4));
  assert.equal(folds(m.box)[0], d, 'the same element, not a new closed one');
  assert.equal(isOpen(d), true);
  assert.equal(titleOf(d), 'Attempts 4');
  assert.equal(rows(d).length, 4);
});

test('another task starts closed', async (t) => {
  const m = await panel(t, task(3));
  await toggle(folds(m.box)[0]!);
  await m.show(task(2, 'N-2'));
  assert.equal(folds(m.box).length, 1);
  assert.equal(isOpen(folds(m.box)[0]!), false);
  assert.equal(titleOf(folds(m.box)[0]!), 'Attempts 2');
});

test('no attempts, no dropdown', async (t) => {
  const m = await panel(t, task(0));
  assert.equal(folds(m.box).length, 0);
  assert.equal(m.view().includes('Attempts'), false);
});

test('E-ink with seven attempts: the opened list still has its second page', async (t) => {
  const m = await panel(t, task(7), { appearance: 'eink' });
  const d = folds(m.box)[0]!;
  await toggle(d);
  assert.equal(titleOf(d), 'Attempts 7');
  assert.equal(rows(d).length, 5);
  await press(byText(d, 'button', 'Next page')!);
  assert.equal(isOpen(d), true);
  assert.deepEqual(rows(d), ['Attempt 6 · tests failed', 'Attempt 7 · tests failed']);
});
