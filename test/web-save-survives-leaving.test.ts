// A choice that is still being saved on the Loop page is there when the owner comes back from another project or screen:
// it shows with "Saving…", the next choice is built on it and sent after it, and nothing old comes back later.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { choose, createElement, find, mount, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';

const { LoopChecksScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');
const { clearSaveQueues, useSaveQueue } = await import('../web/src/lib/save-queue.ts');

type Id = 'p1' | 'p2';
const IDS: Id[] = ['p1', 'p2'];
const APPROVALS = '/api/projects/p1/approvals';
const WAITS = 'What waits for your OK';
const STAGE = 'Stage and risk';

async function loop(t: TestContext) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([
    { path: '/loop/:project/checks', element: createElement(Fragment, null, createElement(LoopChecksScreen), createElement(ToastHost)) },
    { path: '/elsewhere', element: createElement(Fragment, null, createElement('h1', null, 'Elsewhere'), createElement(ToastHost)) },
  ], { initialEntries: ['/loop/p2/checks'] });
  const m = await mount(t, () => createElement(Later));
  const state = {
    stage: { p1: 'development', p2: 'maintained' } as Record<Id, string>,
    approvals: { p1: ['high_risk'], p2: ['sensitive_area'] } as Record<Id, string[]>,
  };
  m.net.on('GET /api/projects', () => ({ projects: IDS.map((id) => ({ id, setup_state: 'ready', values: { stage: state.stage[id] } })), choices: { machines: [] } }));
  for (const id of IDS) {
    const at = `/api/projects/${id}`;
    m.net.on(`GET /api/loops/${id}/settings`, () => ({ values: { preset_id: 'product', goal: 'steady', engineers_max: 2 }, choices: { presets: [{ value: 'product', label: 'Product team' }] } }));
    m.net.on(`GET ${at}/approvals`, () => ({ approvals: state.approvals[id] }));
    m.net.on(`GET ${at}/checks`, () => ({ static: [], full: [], timeout_s: 600 }));
    m.net.on(`GET ${at}/rules`, () => ({ rules: [] }));
    m.net.on(`GET ${at}/people`, () => ({ people: [], choices: { providers: [] } }));
    m.net.on(`GET ${at}/areas`, () => ({ areas: [] }));
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  // A settler made now does not wait for a save that a test is already holding back.
  const settleRest = () => screenSettler(m.box, { quietMs: 40 })();
  const visit = async (path: string) => {
    const settle = screenSettler(m.box, { quietMs: 40 });
    await act(async () => { await router.navigate(path); });
    await settle();
  };
  const go = (id: Id) => visit(`/loop/${id}/checks`);
  await go('p1');
  return { ...m, state, go, visit, router, settleRest };
}
type M = Awaited<ReturnType<typeof loop>>;

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const section = (m: M, heading: string) => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === heading))!;
const approval = (m: M, label: string) => find(all(section(m, WAITS), 'LABEL').find((l) => l.textContent.trim() === label)!, (n) => n.nodeName === 'INPUT')!;
const ticked = (m: M) => ['Every change', 'High-risk changes', 'Changes in a sensitive area'].filter((l) => props(approval(m, l)).checked);
const tick = (m: M, label: string) => act(async () => { props(approval(m, label)).onChange({ target: { checked: true } }); });
const radio = (m: M, value: string) => find(section(m, STAGE), (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
const stageShown = (m: M) => ['prototype', 'development', 'maintained'].filter((s) => props(radio(m, s)).checked);
const saving = (m: M, heading: string) => all(section(m, heading), 'P').some((p) => p.attributes.role === 'status' && p.textContent === 'Saving…');
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH').map(({ path, body }) => ({ path, body }));

/** Every PATCH of `path` waits to be answered: `release(n)` stores the n-th one, or refuses it with `refusal`. */
function held(m: M, path: string, store: (body: any) => void) {
  const waiting: ((refusal?: string) => void)[] = [];
  m.net.on(`PATCH ${path}`, (body) => new Promise<Response>((done) => {
    waiting.push((refusal) => {
      if (refusal) return done(new Response(JSON.stringify({ error: refusal }), { status: 409 }));
      store(body);
      done(new Response('{}', { status: 200, headers: { 'x-change-id': 'c1' } }));
    });
  }) as unknown as Response);
  return async (n = 0, refusal?: string) => {
    await act(async () => { waiting[n]!(refusal); });
    // The lists are read again a moment after a change.
    await act(() => new Promise<void>((done) => setTimeout(done, 120)));
    await m.settleRest();
  };
}
const heldApprovals = (m: M) => held(m, APPROVALS, (body) => { m.state.approvals.p1 = body.approvals; });

test('a tick that is still being saved shows with "Saving…" after going to another project and back', async (t) => {
  const m = await loop(t);
  heldApprovals(m);
  await tick(m, 'Every change');
  await m.go('p2');
  await m.go('p1');
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
  assert.equal(saving(m, WAITS), true);
});

test('a second tick after coming back is sent after the first save, and carries both', async (t) => {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await m.go('p2');
  await m.go('p1');
  await tick(m, 'Changes in a sensitive area');
  await m.settleRest();
  const first = { path: APPROVALS, body: { approvals: ['every_change', 'high_risk'] } };
  assert.deepEqual(patches(m), [first], 'the second waits for the first');
  await release(0);
  assert.deepEqual(patches(m), [first, { path: APPROVALS, body: { approvals: ['every_change', 'high_risk', 'sensitive_area'] } }]);
  assert.equal(saving(m, WAITS), true);
  await release(1);
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes', 'Changes in a sensitive area']);
  assert.equal(saving(m, WAITS), false);
});

test('the same after going to another screen and back', async (t) => {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await m.visit('/elsewhere');
  await m.go('p1');
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
  assert.equal(saving(m, WAITS), true);
  await tick(m, 'Changes in a sensitive area');
  await m.settleRest();
  assert.equal(patches(m).length, 1, 'the second waits for the first');
  await release(0);
  assert.deepEqual(patches(m)[1]!.body, { approvals: ['every_change', 'high_risk', 'sensitive_area'] });
  await release(1);
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes', 'Changes in a sensitive area']);
  assert.equal(saving(m, WAITS), false);
});

test('"Stage and risk": the chosen stage is still shown as being saved, and a second choice is sent after the first', async (t) => {
  const m = await loop(t);
  const release = held(m, '/api/projects/p1', (body) => { m.state.stage.p1 = body.stage; });
  await choose(radio(m, 'prototype'));
  await m.go('p2');
  await m.go('p1');
  assert.deepEqual(stageShown(m), ['prototype']);
  assert.equal(saving(m, STAGE), true);
  await choose(radio(m, 'maintained'));
  await m.settleRest();
  assert.deepEqual(patches(m).map((p) => p.body), [{ stage: 'prototype' }], 'the second waits for the first');
  await release(0);
  assert.deepEqual(patches(m).map((p) => p.body), [{ stage: 'prototype' }, { stage: 'maintained' }]);
  await release(1);
  assert.deepEqual(stageShown(m), ['maintained']);
  assert.equal(saving(m, STAGE), false);
});

test('a save refused while the owner is on another project is told there, and the stored list shows on return', async (t) => {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await m.go('p2');
  await release(0, 'Someone else changed this.');
  assert.ok(m.view().includes('Someone else changed this.'));
  assert.deepEqual(ticked(m), ['Changes in a sensitive area']);
  await m.go('p1');
  assert.deepEqual(ticked(m), ['High-risk changes']);
  assert.equal(saving(m, WAITS), false);
});

test('a save that ended while the owner was away shows the stored list at once, and a later change elsewhere too', async (t) => {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await m.go('p2');
  await release(0);
  m.state.approvals.p1 = ['sensitive_area'];
  // No settling yet: this is what the page shows the moment it is back.
  await act(async () => { await m.router.navigate('/loop/p1/checks'); });
  assert.notDeepEqual(ticked(m), ['High-risk changes'], 'the list from before the save does not show');
  assert.equal(saving(m, WAITS), false);
  await m.settleRest();
  assert.deepEqual(ticked(m), ['Changes in a sensitive area']);
  assert.equal(saving(m, WAITS), false);
});

test('back before the list is read again after the save: the saved list stays shown, not the old one', async (t) => {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await m.go('p2');
  const reads: (() => void)[] = [];
  m.net.on(`GET ${APPROVALS}`, () => new Promise<Response>((done) => {
    reads.push(() => done(new Response(JSON.stringify({ approvals: m.state.approvals.p1 }), { status: 200 })));
  }) as unknown as Response);
  await release(0);
  assert.equal(reads.length, 1, 'read again once, with nobody showing the list');
  await m.go('p1');
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
  assert.equal(saving(m, WAITS), true);
  await act(async () => { reads.forEach((answer) => answer()); });
  await m.settleRest();
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
  assert.equal(saving(m, WAITS), false);
});

test('saves of one project do not wait for saves of another', async (t) => {
  const m = await loop(t);
  heldApprovals(m);
  m.net.on('PATCH /api/projects/p2/approvals', (body) => { m.state.approvals.p2 = body.approvals; return {}; });
  await tick(m, 'Every change');
  await m.go('p2');
  await tick(m, 'High-risk changes');
  await m.settleRest();
  assert.deepEqual(patches(m).map((p) => p.path), [APPROVALS, '/api/projects/p2/approvals']);
  assert.deepEqual(ticked(m), ['High-risk changes', 'Changes in a sensitive area']);
  assert.equal(saving(m, WAITS), false);
});

test('after every queue is forgotten, a late answer changes nothing', async (t) => {
  let hook!: ReturnType<typeof useSaveQueue<string>>;
  let reads = 0;
  const sent: { value: string; refuse: () => void }[] = [];
  function Probe() {
    hook = useSaveQueue<string>('probe', 'a', () => { reads++; }, 'keep_later');
    return null;
  }
  const m = await mount(t, () => createElement(Fragment, null, createElement(Probe), createElement(ToastHost)));
  const send = (value: string) => new Promise<void>((_, no) => { sent.push({ value, refuse: () => no(new Error('no')) }); });
  await act(async () => { hook.save(() => 'b', send); hook.save(() => 'c', send); });
  await act(async () => { clearSaveQueues(); });
  assert.equal(hook.value, 'a');
  assert.equal(hook.saving, false);
  await act(async () => { sent[0]!.refuse(); });
  assert.deepEqual(sent.map((s) => s.value), ['b'], 'the waiting save is not sent');
  assert.equal(reads, 0);
  assert.equal(m.view(), '', 'nothing is told');
});

/** Every GET of `url` from now on waits: `reads[n]()` answers the n-th one with what is stored at that moment. */
function heldReads(m: M, url: string, answer: () => object) {
  const reads: (() => void)[] = [];
  m.net.on(`GET ${url}`, () => new Promise<Response>((done) => {
    reads.push(() => done(new Response(JSON.stringify(answer()), { status: 200 })));
  }) as unknown as Response);
  return reads;
}

test('a save that ended unseen is not shown as being saved during a later read', async (t) => {
  const m = await loop(t);
  const release = held(m, '/api/projects/p1', (body) => { m.state.stage.p1 = body.stage; });
  await choose(radio(m, 'prototype'));
  await m.go('p2');
  await release(0);
  m.state.stage.p1 = 'maintained';
  heldReads(m, '/api/projects', () => ({ projects: [] }));
  await act(async () => { markStale('loops'); });
  await act(async () => { await m.router.navigate('/loop/p1/checks'); });
  assert.deepEqual(stageShown(m), ['prototype']);
  assert.equal(saving(m, STAGE), false, 'nothing is being saved');
});

test('a read overtaken by a newer one does not end the wait for the saved list', async (t) => {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await m.go('p2');
  const reads = heldReads(m, APPROVALS, () => ({ approvals: m.state.approvals.p1 }));
  await release(0);
  await m.go('p1');
  await act(async () => { markStale('loops'); });
  assert.equal(reads.length, 2, 'a newer read has started');
  await act(async () => { reads[0]!(); });
  await m.settleRest();
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
  assert.equal(saving(m, WAITS), true);
  await act(async () => { reads.slice(1).forEach((answer) => answer()); });
  await m.settleRest();
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
  assert.equal(saving(m, WAITS), false);
});
