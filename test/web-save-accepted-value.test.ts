// A choice on the Loop page that the server accepted stays shown until the list has been read again: a later choice that
// is refused, or a read that fails, does not take it back, and the next choice is built on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { choose, createElement, find, mount, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';

const { LoopChecksScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

type Id = 'p1' | 'p2';
const IDS: Id[] = ['p1', 'p2'];
const APPROVALS = '/api/projects/p1/approvals';
const WAITS = 'What waits for your OK';
const STAGE = 'Stage and risk';
const UNREADABLE = 'The disk is busy.';

async function loop(t: TestContext) {
  const router = createMemoryRouter([
    { path: '/loop/:project/checks', element: createElement('div', null, createElement(LoopChecksScreen), createElement(ToastHost)) },
  ], { initialEntries: ['/loop/p2/checks'] });
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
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
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(); });
  await m.settle();
  // A settler made now does not wait for a request that a test is already holding back.
  const settleRest = () => screenSettler(m.box, { quietMs: 40 })();
  const go = async (id: Id) => {
    const settle = screenSettler(m.box, { quietMs: 40 });
    await act(async () => { await router.navigate(`/loop/${id}/checks`); });
    await settle();
  };
  await go('p1');
  /** Something changed elsewhere: what is on screen is read again. */
  const reread = async () => {
    await act(async () => { markStale('loops'); });
    await settleRest();
  };
  return { ...m, state, go, settleRest, reread };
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
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH').map(({ body }) => body);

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
  const now = (n: number, refusal?: string) => act(async () => { waiting[n]!(refusal); });
  return Object.assign(async (n = 0, refusal?: string) => {
    await now(n, refusal);
    // The lists are read again a moment after a change.
    await act(() => new Promise<void>((done) => setTimeout(done, 120)));
    await m.settleRest();
  }, { now });
}
const heldApprovals = (m: M) => held(m, APPROVALS, (body) => { m.state.approvals.p1 = body.approvals; });
const heldStage = (m: M) => held(m, '/api/projects/p1', (body) => { m.state.stage.p1 = body.stage; });

/** Every GET of `url` from now on waits. `answer()` answers all that wait, each with what was stored when it was asked. */
function heldReads(m: M, url: string, body: () => object) {
  const reads: (() => void)[] = [];
  m.net.on(`GET ${url}`, () => {
    const text = JSON.stringify(body());
    return new Promise<Response>((done) => { reads.push(() => done(new Response(text, { status: 200 }))); }) as unknown as Response;
  });
  const now = () => act(async () => { reads.splice(0).forEach((answer) => answer()); });
  return Object.assign(async () => {
    await now();
    await m.settleRest();
  }, { now });
}
const refusedRead = () => new Response(JSON.stringify({ error: UNREADABLE }), { status: 500 });
const breakApprovals = (m: M) => m.net.on(`GET ${APPROVALS}`, refusedRead);
const mendApprovals = (m: M) => m.net.on(`GET ${APPROVALS}`, () => ({ approvals: m.state.approvals.p1 }));
const projects = (m: M) => ({ projects: IDS.map((id) => ({ id, setup_state: 'ready', values: { stage: m.state.stage[id] } })), choices: { machines: [] } });

test('a saved tick stays when the next one is refused, and a tick made before the list is read again is built on it', async (t) => {
  const m = await loop(t);
  m.state.approvals.p1 = [];
  await m.reread();
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await tick(m, 'High-risk changes');
  const answerReads = heldReads(m, APPROVALS, () => ({ approvals: m.state.approvals.p1 }));
  await release(0);
  await release(1, 'Someone else changed this.');
  assert.deepEqual(ticked(m), ['Every change']);
  await tick(m, 'Changes in a sensitive area');
  await m.settleRest();
  assert.deepEqual(patches(m)[2], { approvals: ['every_change', 'sensitive_area'] });
  assert.deepEqual(ticked(m), ['Every change', 'Changes in a sensitive area']);
  await release(2);
  await answerReads();
  assert.deepEqual(ticked(m), ['Every change', 'Changes in a sensitive area']);
  assert.equal(saving(m, WAITS), false);
});

test('a read begun before the save was accepted does not end the wait for the saved tick', async (t) => {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await tick(m, 'Changes in a sensitive area');
  const answerReads = heldReads(m, APPROVALS, () => ({ approvals: m.state.approvals.p1 }));
  await act(async () => { markStale('loops'); });
  // The first save is accepted, and the read from before it ends before anything reads again.
  await release.now(0);
  await answerReads.now();
  await release(1, 'Someone else changed this.');
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
});

async function savedThenUnreadable(t: TestContext) {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  breakApprovals(m);
  await release(0);
  return { m, release };
}
function assertSavedAndUnread(m: M) {
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
  assert.ok(m.view().includes(UNREADABLE), 'the read error shows');
  assert.equal(saving(m, WAITS), false, 'nothing is being saved');
}

test('a saved tick stays when the list cannot be read again, and the next tick is built on it', async (t) => {
  const { m, release } = await savedThenUnreadable(t);
  assertSavedAndUnread(m);
  await tick(m, 'Changes in a sensitive area');
  await m.settleRest();
  assert.equal(saving(m, WAITS), true);
  assert.deepEqual(patches(m)[1], { approvals: ['every_change', 'high_risk', 'sensitive_area'] });
  await release(1);
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes', 'Changes in a sensitive area']);
  assert.equal(saving(m, WAITS), false);
});

test('after a failed read, a refused tick leaves the saved one shown with nothing being saved', async (t) => {
  const { m, release } = await savedThenUnreadable(t);
  await tick(m, 'Changes in a sensitive area');
  await release(1, 'Someone else changed this.');
  assertSavedAndUnread(m);
});

test('the next read that works shows what is stored then', async (t) => {
  const { m } = await savedThenUnreadable(t);
  m.state.approvals.p1 = ['sensitive_area'];
  mendApprovals(m);
  await m.reread();
  assert.deepEqual(ticked(m), ['Changes in a sensitive area']);
  assert.equal(saving(m, WAITS), false);
  // The queue has ended: a later change elsewhere shows too.
  m.state.approvals.p1 = ['every_change'];
  await m.reread();
  assert.deepEqual(ticked(m), ['Every change']);
});

async function savedThenUnreadableWhileAway(t: TestContext) {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  await m.go('p2');
  breakApprovals(m);
  await release(0);
  await m.go('p1');
  return { m, release };
}

test('the same when the save and the failed read ended while the owner was on another project', async (t) => {
  const { m, release } = await savedThenUnreadableWhileAway(t);
  assertSavedAndUnread(m);
  await tick(m, 'Changes in a sensitive area');
  await m.settleRest();
  assert.deepEqual(patches(m)[1], { approvals: ['every_change', 'high_risk', 'sensitive_area'] });
  await release(1);
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes', 'Changes in a sensitive area']);
});

test('after coming back, the next read that works shows what is stored then', async (t) => {
  const { m } = await savedThenUnreadableWhileAway(t);
  m.state.approvals.p1 = ['sensitive_area'];
  mendApprovals(m);
  await m.reread();
  assert.deepEqual(ticked(m), ['Changes in a sensitive area']);
  assert.equal(saving(m, WAITS), false);
});

test('a read that works while no screen shows the choice ends the wait for it', async (t) => {
  const m = await loop(t);
  const release = heldStage(m);
  await choose(radio(m, 'prototype'));
  m.net.on('GET /api/projects', refusedRead);
  await release(0);
  assert.deepEqual(stageShown(m), ['prototype']);
  assert.equal(saving(m, STAGE), false);
  await m.go('p2');
  // Changed elsewhere, and read by the screen of the other project, which reads the same list.
  m.state.stage.p1 = 'maintained';
  m.net.on('GET /api/projects', () => projects(m));
  await m.reread();
  m.net.on('GET /api/projects', refusedRead);
  await m.go('p1');
  assert.deepEqual(stageShown(m), ['maintained']);
});

test('"Stage and risk": the saved stage shows when the next choice is refused, before and after the read', async (t) => {
  const m = await loop(t);
  const release = heldStage(m);
  await choose(radio(m, 'prototype'));
  await choose(radio(m, 'maintained'));
  const answerReads = heldReads(m, '/api/projects', () => projects(m));
  await release(0);
  await release(1, 'Someone else changed this.');
  assert.deepEqual(stageShown(m), ['prototype']);
  await answerReads();
  assert.deepEqual(stageShown(m), ['prototype']);
  assert.equal(saving(m, STAGE), false);
});

test('a refused only save shows the stored list at once, with nothing being saved', async (t) => {
  const m = await loop(t);
  const release = heldApprovals(m);
  await tick(m, 'Every change');
  heldReads(m, APPROVALS, () => ({ approvals: m.state.approvals.p1 }));
  await release(0, 'Someone else changed this.');
  assert.deepEqual(ticked(m), ['High-risk changes']);
  assert.equal(saving(m, WAITS), false);
});
