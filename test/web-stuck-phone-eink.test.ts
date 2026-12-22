// The stuck line on the phone's opened row and in the E-ink card detail: said in the mode's wording, with no inline colour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { BoardCard } from '../shared/board.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const { Detail } = await import('../web/src/screens/now/Detail.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { isEink, getAppearance } = await import('../web/src/lib/appearance.ts');

const STUCK = { tech: 'stuck: 5 h in building', plain: 'Stuck: it has been in building for 5 hours.' };
const stuckLine = (box: Node_) => find(box, (n) => n.attributes['data-pick'] === 'stuck');

test('phone: after pressing the Building row, the plain stuck text is shown in Simple', async (t: TestContext) => {
  const cards: BoardCard[] = [{
    id: 'w1', stage: 'building', priority: 'medium', title: 'Title of w1', projectName: 'Notch',
    status: { tech: 'job leased', plain: 'working on it' }, stuck: STUCK,
  }];
  const m = await mount(t, () => createElement(Board, { cards, onOpen: () => {}, since: new Date(2026, 11, 20).getTime() }), { me: null, width: 390 });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  const row = find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-expanded'] !== undefined && n.textContent.startsWith('Building'))!;
  await press(row); // Building starts open as the first non-empty row: close it, then open it again
  assert.equal(row.attributes['aria-expanded'], 'false');
  assert.equal(stuckLine(m.box), undefined);
  await press(row);
  assert.equal(row.attributes['aria-expanded'], 'true');
  assert.match(m.view(), /Stuck: it has been in building for 5 hours\./);
  assert.equal(m.view().includes('stuck: 5 h in building'), false);
  assert.ok(stuckLine(m.box));
  assert.match(stuckLine(m.box)!.attributes.class, /\btext-warn\b/);
});

async function eink(t: TestContext, mode: Mode) {
  const task: TaskDetail = {
    id: 'N-2', stage: 'building', priority: 'high', title: 'Slow one', projectName: 'Notch',
    status: { tech: 'building', plain: 'Being built.' },
    attempts: [], assignees: [{ value: 'auto', label: { tech: 'Automatic', plain: 'Automatic' } }], assigned: 'auto',
    reason: { tech: 'not assigned yet', plain: 'Nobody has this task yet.' }, stuck: STUCK,
  };
  const m = await mount(t, () => createElement(Detail, { task, onClose: () => {} }), { me: null, saved: { 'vibmngr-appearance': 'eink' } });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  assert.equal(isEink(), true);
  assert.equal(getAppearance(), 'eink');
  return m;
}

test('E-ink detail: the plain stuck text in Simple, the technical one in Advanced', async (t) => {
  const simple = await eink(t, 'simple');
  assert.match(simple.view(), /Stuck: it has been in building for 5 hours\./);
  assert.equal(simple.view().includes('stuck: 5 h in building'), false);
  const adv = await eink(t, 'advanced');
  assert.match(adv.view(), /stuck: 5 h in building/);
  assert.equal(adv.view().includes('Stuck: it has been'), false);
});

test('E-ink detail: the stuck line carries no inline colour style', async (t) => {
  const m = await eink(t, 'simple');
  const line = stuckLine(m.box)!;
  assert.ok(line);
  assert.match(line.attributes.class, /\btext-warn\b/);
  assert.equal(line.attributes.style, undefined);
  assert.equal((line.all() as Node_[]).some((n) => n.attributes.style !== undefined), false);
});
