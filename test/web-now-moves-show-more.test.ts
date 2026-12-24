// Team's moves on Now: "and N more" is a button that lists every move sent, and "Show fewer" goes back to the newest five.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { TeamMove } from '../shared/now-status.ts';
import { APPEARANCES } from '../shared/api.ts';

const { TeamMoves } = await import('../web/src/screens/now/Status.tsx');

const START = new Date(2026, 11, 20).getTime();
const move = (n: number): TeamMove => ({ at: new Date(2026, 11, 20, 10, n).getTime(), text: { tech: `N-${n} merged`, plain: `Move number ${n}.` } });
const moves = (n: number) => Array.from({ length: n }, (_, i) => move(i + 1));

async function feed(t: TestContext, count: number, appearance?: string) {
  let send: (moves: TeamMove[]) => void = () => {};
  function Feed() {
    const [given, setGiven] = useState(() => moves(count));
    send = setGiven;
    return createElement(TeamMoves, { moves: given, since: START });
  }
  const saved = appearance ? { 'vibmngr-appearance': appearance } : undefined;
  const m = await mount(t, () => createElement(Feed), { me: null, saved });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  return { ...m, arrive: (next: TeamMove[]) => act(async () => send(next)) };
}

const buttons = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON');
const listed = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'LI').map((n) => Number(/Move number (\d+)\./.exec(n.textContent)![1]));
const focused = (box: Node_) => (box as any).ownerDocument.activeElement;

test('8 moves: the button shows the rest, then five again, and keeps the keyboard', async (t) => {
  const m = await feed(t, 8);
  assert.deepEqual(listed(m.box), [8, 7, 6, 5, 4]);
  const more = byText(m.box, 'button', 'and 3 more')!;
  assert.equal(more.attributes['aria-expanded'], 'false');
  assert.equal(more.attributes['aria-label'], "and 3 more of the team's moves");

  await press(more);
  assert.deepEqual(listed(m.box), [8, 7, 6, 5, 4, 3, 2, 1]);
  assert.equal(byText(m.box, 'button', 'Show fewer'), more);
  assert.equal(more.attributes['aria-expanded'], 'true');
  assert.equal(more.attributes['aria-label'], "Show fewer of the team's moves");
  assert.equal(focused(m.box), more);

  await press(more);
  assert.deepEqual(listed(m.box), [8, 7, 6, 5, 4]);
  assert.equal(byText(m.box, 'button', 'and 3 more'), more);
  assert.equal(more.attributes['aria-expanded'], 'false');
  assert.equal(focused(m.box), more);
});

test('5 moves: no button', async (t) => {
  const m = await feed(t, 5);
  assert.deepEqual(listed(m.box), [5, 4, 3, 2, 1]);
  assert.equal(buttons(m.box).length, 0);
});

test('a move that arrives while the list is open is listed first, and the list stays open', async (t) => {
  const m = await feed(t, 8);
  const more = byText(m.box, 'button', 'and 3 more')!;
  await press(more);
  await m.arrive(moves(9));
  assert.deepEqual(listed(m.box), [9, 8, 7, 6, 5, 4, 3, 2, 1]);
  assert.equal(byText(m.box, 'button', 'Show fewer'), more);
  assert.equal(more.attributes['aria-expanded'], 'true');
  assert.equal(focused(m.box), more);
});

test('E-ink: pages, and no button for the rest', async (t) => {
  const m = await feed(t, 8, 'eink');
  assert.deepEqual(listed(m.box), [8, 7, 6, 5, 4]);
  assert.deepEqual(buttons(m.box).map((b) => b.textContent), ['Previous page', 'Next page']);
  await press(byText(m.box, 'button', 'Next page'));
  assert.deepEqual(listed(m.box), [3, 2, 1]);
  assert.match(m.view(), /Page 2 of 2/);
});

for (const appearance of APPEARANCES) {
  test(`${appearance}: every button under the moves is 44 px`, async (t) => {
    const m = await feed(t, 8, appearance);
    const all = buttons(m.box);
    // E-ink has its two page buttons instead of the one for the rest.
    assert.equal(all.length, appearance === 'eink' ? 2 : 1);
    for (const b of all) assert.ok(/\bmin-h-target\b/.test(b.attributes.class), b.textContent);
  });
}
