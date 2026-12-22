// The "new" mark on Now cards: what moved since this device last looked, kept in localStorage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, mount, store } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { BoardCard } from '../shared/board.ts';
import type { Stage } from '../shared/flow.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const KEY = 'vibmngr-seen-cards';
const START = new Date(2026, 11, 20).getTime();

const card = (id: string, stage: Stage): BoardCard => ({
  id, stage, priority: 'medium', title: `Title of ${id}`, projectName: 'Notch', status: { tech: 'tech', plain: 'plain' },
});
const cards = [card('same', 'ready'), card('moved', 'building'), card('fresh', 'ready')];
const mark = (box: Node_, id: string) => (box.all() as Node_[]).find((n) => n.nodeName === 'BUTTON' && n.textContent.includes(`Title of ${id}`))!.textContent.includes('new');

// A wrapper that can take the board away, so the test can see what is saved when the owner leaves.
const { useState } = await import('react');
let leave = () => {};
function Holder() {
  const [shown, setShown] = useState(true);
  leave = () => setShown(false);
  return shown ? createElement(Board, { cards, onOpen: () => {}, since: START }) : null;
}
const open = (t: TestContext, saved?: Record<string, string>) => mount(t, () => createElement(Holder), { me: null, saved });

test('nothing stored: a first visit marks no card', async (t) => {
  const m = await open(t);
  for (const id of ['same', 'moved', 'fresh']) assert.equal(mark(m.box, id), false);
});

test('a stored snapshot: a moved card and an unknown card say "new", an unchanged one does not', async (t) => {
  const m = await open(t, { [KEY]: JSON.stringify({ same: 'ready', moved: 'ready' }) });
  assert.equal(mark(m.box, 'same'), false);
  assert.equal(mark(m.box, 'moved'), true);
  assert.equal(mark(m.box, 'fresh'), true);
  assert.equal(store.get(KEY), JSON.stringify({ same: 'ready', moved: 'ready' }), 'nothing is saved while the page is shown');
});

test('leaving the page saves the stages the cards are in', async (t) => {
  await open(t, { [KEY]: JSON.stringify({ old: 'merged' }) });
  assert.equal(store.get(KEY), JSON.stringify({ old: 'merged' }));
  await act(async () => leave());
  assert.deepEqual(JSON.parse(store.get(KEY)!), { old: 'merged', same: 'ready', moved: 'building', fresh: 'ready' });
});

test('hiding the page saves too, and the marks stay', async (t) => {
  const doc = (globalThis as any).document;
  const m = await open(t, { [KEY]: JSON.stringify({ same: 'ready', moved: 'ready' }) });
  doc.visibilityState = 'hidden';
  try { await act(async () => doc.fire('visibilitychange', {})); } finally { doc.visibilityState = 'visible'; }
  assert.deepEqual(JSON.parse(store.get(KEY)!), { same: 'ready', moved: 'building', fresh: 'ready' });
  assert.equal(mark(m.box, 'moved'), true);
});

test('a damaged stored value is a first visit and does not crash', async (t) => {
  const m = await open(t, { [KEY]: 'not json {' });
  for (const id of ['same', 'moved', 'fresh']) assert.equal(mark(m.box, id), false);
});
