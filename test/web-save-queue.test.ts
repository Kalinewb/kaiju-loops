// The save queue on its own: saves go one after another, the newest value shows at once, the answer is read again once
// after the last save, and a refusal either shows the stored value again or keeps a later choice.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { act } from 'react';
import { createElement, mount } from './helpers/web-harness.ts';
import type { AfterRefusal } from '../web/src/lib/save-queue.ts';

const { useSaveQueue } = await import('../web/src/lib/save-queue.ts');

async function queue(t: TestContext, afterRefusal: AfterRefusal) {
  let hook!: ReturnType<typeof useSaveQueue<string[]>>;
  let reads = 0;
  const sent: { value: string[]; ok: () => void; refuse: () => void }[] = [];
  function Probe() {
    hook = useSaveQueue<string[]>('letters', ['a'], () => { reads++; }, afterRefusal);
    return null;
  }
  await mount(t, () => createElement(Probe));
  const send = (value: string[]) => new Promise<void>((ok, no) => { sent.push({ value, ok, refuse: () => no(new Error('no')) }); });
  const add = (item: string) => act(async () => { hook.save((base) => [...base, item], send); });
  const answer = (n: number, how: 'ok' | 'refuse') => act(async () => { sent[n]![how](); });
  return { add, answer, sent, value: () => hook.value, saving: () => hook.saving, reads: () => reads };
}

test('two quick saves reach the server one after the other, and the answer is read again once after the last', async (t) => {
  const q = await queue(t, 'show_stored');
  assert.equal(q.saving(), false);
  await q.add('b');
  await q.add('c');
  assert.deepEqual(q.value(), ['a', 'b', 'c'], 'the newest value shows before any answer');
  assert.equal(q.saving(), true);
  assert.deepEqual(q.sent.map((s) => s.value), [['a', 'b']], 'the second waits for the first');
  await q.answer(0, 'ok');
  assert.deepEqual(q.sent.map((s) => s.value), [['a', 'b'], ['a', 'b', 'c']], 'the second is built on the first');
  assert.equal(q.reads(), 0);
  await q.answer(1, 'ok');
  assert.equal(q.reads(), 1);
  assert.equal(q.saving(), false);
});

test('show_stored: a refused save shows the stored value again, even with a later save on its way', async (t) => {
  const q = await queue(t, 'show_stored');
  await q.add('b');
  await q.add('c');
  await q.answer(0, 'refuse');
  assert.deepEqual(q.value(), ['a']);
  assert.equal(q.saving(), true);
  await q.answer(1, 'ok');
  assert.equal(q.reads(), 1);
  assert.equal(q.saving(), false);
});

test('keep_later: a refused save keeps the later choice that is on its way', async (t) => {
  const q = await queue(t, 'keep_later');
  await q.add('b');
  await q.add('c');
  await q.answer(0, 'refuse');
  assert.deepEqual(q.value(), ['a', 'b', 'c']);
  await q.answer(1, 'ok');
  assert.equal(q.reads(), 1);
});

test('keep_later: a refused last save shows the stored value', async (t) => {
  const q = await queue(t, 'keep_later');
  await q.add('b');
  await q.answer(0, 'refuse');
  assert.deepEqual(q.value(), ['a']);
  assert.equal(q.saving(), false);
  assert.equal(q.reads(), 1);
});
