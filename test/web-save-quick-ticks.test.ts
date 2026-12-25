// Quick ticks, where each choice builds on the one before: every save is worked out again when its turn comes, so a saved
// tick is not taken back by the next save, and a refused one is not sent along with it.
// State transition testing: a choice waits, is on its way, is accepted or refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';
import type { AfterRefusal } from '../web/src/lib/save-queue.ts';

const { useSaveQueue } = await import('../web/src/lib/save-queue.ts');
const { LoopChecksScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

async function queue(t: TestContext, afterRefusal: AfterRefusal) {
  let hook!: ReturnType<typeof useSaveQueue<string[]>>;
  const sent: { value: string[]; ok: () => void; refuse: () => void }[] = [];
  const reads: (() => void)[] = [];
  function Probe() {
    // The read right after the last save fails, so an accepted value stays shown over the stored one.
    hook = useSaveQueue<string[]>('letters', ['a'], () => Promise.resolve(false), afterRefusal, (heard) => { reads.push(heard); });
    return null;
  }
  await mount(t, () => createElement(Probe));
  const send = (value: string[]) => new Promise<void>((ok, no) => { sent.push({ value, ok, refuse: () => no(new Error('no')) }); });
  const change = (next: (base: string[]) => string[]) => act(async () => { hook.save(next, send); });
  const add = (item: string) => change((base) => [...base, item]);
  const remove = (item: string) => change((base) => base.filter((x) => x !== item));
  const answer = (n: number, how: 'ok' | 'refuse') => act(async () => { sent[n]![how](); });
  /** A read begun after the n-th accepted save has worked. */
  const read = (n: number) => act(async () => { reads[n]!(); });
  return { add, remove, answer, read, values: () => sent.map((s) => s.value), value: () => hook.value, saving: () => hook.saving };
}

test('a tick made while an accepted one is still on its way is sent with it', async (t) => {
  const q = await queue(t, 'show_stored');
  await q.add('b');
  await q.add('c');
  await q.add('d');
  await q.answer(0, 'ok');
  await q.answer(1, 'refuse');
  await q.add('e');
  await q.answer(2, 'ok');
  assert.deepEqual(q.values()[3], ['a', 'b', 'd', 'e']);
  assert.deepEqual(q.value(), ['a', 'b', 'd', 'e'], 'what is sent is what shows');
  await q.answer(3, 'ok');
  assert.deepEqual(q.value(), ['a', 'b', 'd', 'e']);
  assert.equal(q.saving(), false);
});

test('a refused tick is not sent along with the one that waited for it', async (t) => {
  const q = await queue(t, 'show_stored');
  await q.add('b');
  await q.add('c');
  await q.answer(0, 'refuse');
  assert.deepEqual(q.values()[1], ['a', 'c']);
  assert.deepEqual(q.value(), ['a'], 'the refusal shows the stored value while the later save is on its way');
  await q.answer(1, 'ok');
  assert.deepEqual(q.value(), ['a', 'c']);
  assert.equal(q.saving(), false);
});

test('when every save is accepted, each one holds all the ticks before it', async (t) => {
  const q = await queue(t, 'show_stored');
  await q.add('b');
  await q.add('c');
  assert.deepEqual(q.value(), ['a', 'b', 'c']);
  await q.answer(0, 'ok');
  await q.answer(1, 'ok');
  assert.deepEqual(q.values(), [['a', 'b'], ['a', 'b', 'c']]);
  assert.deepEqual(q.value(), ['a', 'b', 'c']);
});

test('a choice that takes something out is also made from the newest accepted value', async (t) => {
  const q = await queue(t, 'show_stored');
  await q.add('b');
  await q.add('c');
  await q.remove('a');
  await q.answer(0, 'ok');
  await q.answer(1, 'refuse');
  assert.deepEqual(q.values()[2], ['b']);
  await q.answer(2, 'ok');
  assert.deepEqual(q.value(), ['b']);
});

test('an accepted tick that was already read back is still in a choice made before it was accepted', async (t) => {
  const q = await queue(t, 'show_stored');
  await q.add('b');
  await q.add('c');
  await q.add('d');
  await q.answer(0, 'ok');
  await q.read(0);
  await q.answer(1, 'refuse');
  assert.deepEqual(q.values()[2], ['a', 'b', 'd']);
});

test('keep_later: what was chosen is sent as it was', async (t) => {
  const q = await queue(t, 'keep_later');
  await q.add('b');
  await q.add('c');
  await q.answer(0, 'refuse');
  assert.deepEqual(q.values(), [['a', 'b'], ['a', 'b', 'c']]);
  assert.deepEqual(q.value(), ['a', 'b', 'c']);
  await q.answer(1, 'ok');
  assert.deepEqual(q.value(), ['a', 'b', 'c']);
});

const APPROVALS = '/api/projects/p1/approvals';
const LABELS = ['Every change', 'High-risk changes', 'Changes in a sensitive area'];

/** The Loop page of a project with nothing ticked. Every save waits until `answer` lets it through or refuses it. */
async function loop(t: TestContext) {
  const router = createMemoryRouter([
    { path: '/loop/:project/checks', element: createElement('div', null, createElement(LoopChecksScreen), createElement(ToastHost)) },
  ], { initialEntries: ['/loop/p1/checks'] });
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  const state = { stored: [] as string[] };
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', setup_state: 'ready', values: { stage: 'development' } }], choices: { machines: [] } }));
  m.net.on('GET /api/loops/p1/settings', () => ({ values: { preset_id: 'product', goal: 'steady', engineers_max: 2 }, choices: { presets: [{ value: 'product', label: 'Product team' }] } }));
  m.net.on(`GET ${APPROVALS}`, () => ({ approvals: state.stored }));
  m.net.on('GET /api/projects/p1/checks', () => ({ static: [], full: [], timeout_s: 600 }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(); });
  await m.settle();

  const waiting: ((refusal?: string) => void)[] = [];
  m.net.on(`PATCH ${APPROVALS}`, (body: any) => new Promise<Response>((done) => {
    waiting.push((refusal) => {
      if (refusal) return done(new Response(JSON.stringify({ error: refusal }), { status: 409 }));
      state.stored = body.approvals;
      done(new Response('{}', { status: 200, headers: { 'x-change-id': 'c1' } }));
    });
  }) as unknown as Response);
  const answer = async (n: number, refusal?: string) => {
    await act(async () => { waiting[n]!(refusal); });
    // The list is read again a moment after a change.
    await act(() => new Promise<void>((done) => setTimeout(done, 120)));
    await screenSettler(m.box, { quietMs: 40 })();
  };

  const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
  const section = () => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === 'What waits for your OK'))!;
  const box = (label: string) => find(all(section(), 'LABEL').find((l) => l.textContent.trim() === label)!, (n) => n.nodeName === 'INPUT')!;
  return {
    state,
    answer,
    tick: (label: string) => act(async () => { props(box(label)).onChange({ target: { checked: true } }); }),
    ticked: () => LABELS.filter((l) => props(box(l)).checked),
    saving: () => all(section(), 'P').some((p) => p.attributes.role === 'status' && p.textContent === 'Saving…'),
    patches: () => m.net.sent.filter((s) => s.method === 'PATCH').map(({ body }) => body),
  };
}

test('Loop page: a refused tick is not saved by the next one', async (t) => {
  const m = await loop(t);
  await m.tick('Every change');
  await m.tick('High-risk changes');
  await m.answer(0, 'Someone else changed this.');
  assert.deepEqual(m.patches()[1], { approvals: ['high_risk'] });
  await m.answer(1);
  assert.deepEqual(m.ticked(), ['High-risk changes']);
  assert.deepEqual(m.state.stored, ['high_risk']);
  assert.equal(m.saving(), false);
});

test('Loop page: a refused box ticked again does not take out the tick saved in between', async (t) => {
  const m = await loop(t);
  for (const label of LABELS) await m.tick(label);
  await m.answer(0);
  await m.answer(1, 'Someone else changed this.');
  await m.tick('High-risk changes');
  await m.answer(2);
  await m.answer(3);
  assert.deepEqual(m.patches().slice(2), [
    { approvals: ['every_change', 'sensitive_area'] },
    { approvals: ['every_change', 'high_risk', 'sensitive_area'] },
  ]);
  assert.deepEqual(m.state.stored, ['every_change', 'high_risk', 'sensitive_area']);
  assert.deepEqual(m.ticked(), LABELS);
  assert.equal(m.saving(), false);
});
