// The Plan's lists: what each shows in each mode, what each button asks for, and that every change offers Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, filled, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';
import type { PlanListsProps } from '../web/src/screens/plan/PlanLists.tsx';

const { PlanLists } = await import('../web/src/screens/plan/PlanLists.tsx');
const { createElement: h, Fragment } = await import('react');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const goal = (id: string, title: string, more = {}) => ({ id, title, project: null, progress: { tech: `${id}: 0/0`, plain: 'Not started' }, merged: 0, total: 0, ...more });
const task = (id: string, more = {}) => ({ id, title: `Title of ${id}`, project: 'Notch', priority: 'medium' as const, why: null, ...more });
const idea = (id: string, text: string, more = {}) => ({ id, text, project: 'Notch', projectId: 'p1', state: 'new' as const, status: null, ...more });
const changed = (changeId: string | null, plain: string) => ({ changeId, note: { code: 'x', tech: `tech: ${plain}`, plain } });

const DATA = {
  goals: [goal('g1', 'Live board'), goal('g2', 'Run records', { project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 })],
  queue: [task('N-1'), task('N-2', { priority: 'high', why: { tech: 'queue_pin set by the owner', plain: 'You moved it to the top.' } })],
  ideas: [idea('i1', 'Team presets')],
  projects: [{ id: 'p1', name: 'Notch' }, { id: 'p2', name: 'Kaiju' }],
};

async function lists(t: TestContext, over: Partial<PlanListsProps> = {}, opts: { mode?: Mode; saved?: Record<string, string> } = {}) {
  const calls: unknown[][] = [];
  const ask = (name: string, said: string) => async (...args: unknown[]) => { calls.push([name, ...args]); return changed(`c-${name}`, said); };
  const all: PlanListsProps = {
    ...DATA,
    onMove: ask('move', 'Goal moved.'), onTop: ask('top', 'It is now first in the queue.'), onShape: ask('shape', 'Shaping.'), onDrop: ask('drop', 'Idea dropped.'),
    onUndo: async (id) => { calls.push(['undo', id]); },
    ...over,
  };
  const m = await mount(t, () => h(Fragment, null, createElement(PlanLists, all), createElement(ToastHost)), { me: null, saved: opts.saved });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }));
  return { ...m, calls };
}

const region = (box: Node_, name: string) => find(box, (n) => n.attributes['data-pick'] === `the ${name} list`)!;
const buttons = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON');
const named = (box: Node_, label: string) => buttons(box).find((b) => b.attributes['aria-label'] === label);
const off = (b: Node_) => Boolean(props(b).disabled);
const messages = (box: Node_) => (box.all() as Node_[]).filter((n) => n.attributes.role === 'status' || n.attributes.role === 'alert');

test('three lists in order, with their words and no technical ones in Simple', async (t) => {
  const m = await lists(t);
  const view = m.view();
  assert.ok(view.indexOf('Goals, in order') < view.indexOf('Queue') && view.indexOf('Queue') < view.indexOf('Ideas'));
  assert.match(region(m.box, 'Goals, in order').textContent, /1Live boardNot started.*2Run recordsNotch · 1 of 4 tasks mergedDone 25%/);
  assert.match(region(m.box, 'Queue').textContent, /1Title of N-1NotchMediumTop2Title of N-2Notch · You moved it to the top\.HighTop/);
  assert.match(region(m.box, 'Ideas').textContent, /Team presetsNotchShape itDrop/);
  for (const hidden of ['N-1 ', 'queue_pin', 'tasks: 0/0', 'g1']) assert.equal(view.includes(hidden), false, hidden);
  assert.equal(dialogs(m.box).length, 0);
  assert.deepEqual(filled(m.box).map((b) => b.textContent), ['Shape it']);
  for (const b of buttons(m.box)) assert.match(b.attributes.class, /\bmin-h-target\b/);
});

test('Advanced shows the task ids and the technical wording', async (t) => {
  const m = await lists(t, {}, { mode: 'advanced' });
  assert.match(m.view(), /N-1 Title of N-1/);
  assert.match(m.view(), /queue_pin set by the owner/);
  assert.match(m.view(), /1\/4 tasks merged/);
  assert.equal(m.view().includes('You moved it to the top.'), false);
});

test('empty lists say so', async (t) => {
  const m = await lists(t, { goals: [], queue: [], ideas: [] });
  assert.match(m.view(), /No goals yet\./);
  assert.match(m.view(), /Nothing is waiting in the queue\./);
  assert.match(m.view(), /No ideas yet\./);
  assert.equal(buttons(m.box).length, 0);
});

test('the first goal cannot move up, the last cannot move down, the first task needs no Top', async (t) => {
  const m = await lists(t);
  assert.equal(off(named(m.box, 'Move up: Live board')!), true);
  assert.equal(off(named(m.box, 'Move down: Live board')!), false);
  assert.equal(off(named(m.box, 'Move up: Run records')!), false);
  assert.equal(off(named(m.box, 'Move down: Run records')!), true);
  assert.equal(off(named(m.box, 'Top: Title of N-1')!), true);
  assert.equal(off(named(m.box, 'Top: Title of N-2')!), false);
});

test('every button asks for its change at once, says what happened and offers Undo', async (t) => {
  for (const [find_, call, said] of [
    [(b: Node_) => named(b, 'Move down: Live board'), ['move', 'g1', 'down'], 'Goal moved.'],
    [(b: Node_) => named(b, 'Move up: Run records'), ['move', 'g2', 'up'], 'Goal moved.'],
    [(b: Node_) => named(b, 'Top: Title of N-2'), ['top', 'N-2'], 'It is now first in the queue.'],
    [(b: Node_) => byText(b, 'button', 'Shape it'), ['shape', 'i1', undefined], 'Shaping.'],
    [(b: Node_) => byText(b, 'button', 'Drop'), ['drop', 'i1'], 'Idea dropped.'],
  ] as const) {
    await t.test(String(call), async (t2) => {
      const m = await lists(t2);
      await press(find_(m.box));
      assert.deepEqual(m.calls, [[...call]]);
      assert.equal(dialogs(m.box).length, 0);
      assert.ok(messages(m.box).some((n) => n.textContent.includes(said)), said);
      await press(byText(m.box, 'button', 'Undo'));
      assert.deepEqual(m.calls.at(-1), ['undo', `c-${call[0]}`]);
      assert.ok(messages(m.box).some((n) => n.textContent.includes('Undone.')));
    });
  }
});

test('nothing to undo: the message has no Undo, and Advanced reads the technical one', async (t) => {
  const m = await lists(t, { onDrop: async () => changed(null, 'Already so.') }, { mode: 'advanced' });
  await press(byText(m.box, 'button', 'Drop'));
  assert.match(m.view(), /tech: Already so\./);
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('a refused change shows why and the buttons work again', async (t) => {
  const m = await lists(t, { onDrop: async () => { throw new Error('This idea was already shaped or dropped, so nothing was changed.'); } });
  await press(byText(m.box, 'button', 'Drop'));
  assert.ok(messages(m.box).some((n) => n.attributes.role === 'alert' && n.textContent.includes('already shaped or dropped')));
  assert.equal(off(byText(m.box, 'button', 'Drop')!), false);
});

test('while one change is being saved, a second press does nothing', async (t) => {
  let finish!: () => void;
  let asked = 0;
  const m = await lists(t, { onDrop: () => { asked++; return new Promise((done) => { finish = () => done(changed('c', 'Idea dropped.')); }); } });
  await press(byText(m.box, 'button', 'Drop'));
  assert.equal(off(byText(m.box, 'button', 'Drop')!), true);
  assert.equal(off(byText(m.box, 'button', 'Shape it')!), true);
  await press(byText(m.box, 'button', 'Drop'));
  assert.equal(asked, 1);
  await act(async () => finish());
  assert.equal(off(byText(m.box, 'button', 'Drop')!), false);
});

test('an idea for no project asks which, starting with the first; an idea being shaped only says so', async (t) => {
  const m = await lists(t, {
    ideas: [
      idea('i1', 'Anywhere', { project: null, projectId: null }),
      idea('i2', 'On its way', { state: 'shaping', status: { tech: 'shaping · triage: N-9', plain: 'Waiting for the product manager to shape it.' } }),
    ],
  });
  const ideas = region(m.box, 'Ideas');
  assert.match(ideas.textContent, /On its wayNotchWaiting for the product manager to shape it\./);
  assert.equal(buttons(ideas).filter((b) => b.textContent === 'Shape it').length, 1);
  const select = find(ideas, (n) => n.nodeName === 'SELECT')!;
  await press(byText(ideas, 'button', 'Shape it'));
  assert.deepEqual(m.calls.at(-1), ['shape', 'i1', 'p1']);
  await act(async () => props(select).onChange({ target: { value: 'p2' } }));
  await press(byText(ideas, 'button', 'Shape it'));
  assert.deepEqual(m.calls.at(-1), ['shape', 'i1', 'p2']);
});

const long = Array.from({ length: 11 }, (_, i) => task(`N-${i + 1}`));

test('a long queue shows eight and the rest on request', async (t) => {
  const m = await lists(t, { queue: long });
  const tops = () => buttons(region(m.box, 'Queue')).filter((b) => b.textContent === 'Top').length;
  assert.equal(tops(), 8);
  await press(byText(m.box, 'button', 'Show all 11'));
  assert.equal(tops(), 11);
  await press(byText(m.box, 'button', 'Show fewer'));
  assert.equal(tops(), 8);
});

test('E-ink: the queue is paged, and the numbers go on across pages', async (t) => {
  const m = await lists(t, { queue: long }, { saved: { 'vibmngr-appearance': 'eink' } });
  const queue = () => region(m.box, 'Queue');
  assert.match(queue().textContent, /Page 1 of 3/);
  assert.equal(queue().textContent.includes('Show all'), false);
  await press(byText(queue(), 'button', 'Next page'));
  assert.match(queue().textContent, /5Title of N-5/);
  assert.equal(off(named(m.box, 'Top: Title of N-5')!), false);
});
