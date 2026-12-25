// Going from one project's loop to another's (the pills in the top bar) starts the page afresh: no half-filled form, no
// choice still being saved and no queued tick is carried over to the other project. Both projects are already read, which
// is when the screen stays up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, eventSources, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';

const { LoopChecksScreen, LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

type Id = 'p1' | 'p2';
const IDS: Id[] = ['p1', 'p2'];

async function loop(t: TestContext, mode: 'simple' | 'advanced' = 'simple', page: 'checks' | 'team' = 'checks') {
  const screen = page === 'team' ? LoopTeamScreen : LoopChecksScreen;
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: `/loop/:project/${page}`, element: createElement(Fragment, null, createElement(screen), createElement(ToastHost)) }], { initialEntries: [`/loop/p2/${page}`] });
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
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  // A settler made now does not wait for a save that a test is already holding back.
  const go = async (id: Id) => {
    const settle = screenSettler(m.box, { quietMs: 40 });
    await act(async () => { await router.navigate(`/loop/${id}/${page}`); });
    await settle();
  };
  await go('p1');
  return { ...m, state, go };
}
type M = Awaited<ReturnType<typeof loop>>;

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const form = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const section = (m: M, heading: string) => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === heading))!;
const labelled = (f: Node_, label: string) => {
  const l = find(f, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(f, (n) => n.attributes.id !== undefined && n.attributes.id === l.attributes.for)!;
};
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const writes = (m: M) => m.net.sent.filter((s) => s.method !== 'GET').map(({ method, path, body }) => ({ method, path, body }));
const approval = (m: M, label: string) => find(all(section(m, 'What waits for your OK'), 'LABEL').find((l) => l.textContent.trim() === label)!, (n) => n.nodeName === 'INPUT')!;
const ticked = (m: M) => ['Every change', 'High-risk changes', 'Changes in a sensitive area'].filter((l) => props(approval(m, l)).checked);
const tick = (m: M, label: string) => act(async () => { props(approval(m, label)).onChange({ target: { checked: true } }); });
const radio = (m: M, value: string) => find(section(m, 'Stage and risk'), (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
const stageShown = (m: M) => ['prototype', 'development', 'maintained'].filter((s) => props(radio(m, s)).checked);
const saving = (m: M, heading: string) => all(section(m, heading), 'P').some((p) => p.attributes.role === 'status' && p.textContent === 'Saving…');
/** A PATCH of `path` that waits for `release`, which stores what was sent. */
function held(m: M, path: string, store: (body: any) => void) {
  let release: () => void = () => {};
  m.net.on(`PATCH ${path}`, (body) => new Promise<Response>((done) => {
    release = () => { store(body); done(new Response('{}', { status: 200, headers: { 'x-change-id': 'c1' } })); };
  }) as unknown as Response);
  return async () => {
    await act(async () => { release(); });
    // The lists are read again a moment after a change.
    await act(() => new Promise<void>((done) => setTimeout(done, 120)));
    await m.settle();
  };
}

test('a half-filled "Add an area" form does not follow to the other project', async (t) => {
  const m = await loop(t);
  await press(byText(m.box, 'button', 'Add an area'));
  await type(labelled(form(m, 'Add an area'), 'Name'), 'login');
  await m.go('p2');
  assert.ok(form(m, 'Add an area') === undefined);
  assert.deepEqual(writes(m), []);
});

test('a half-filled "Add a person" form does not follow to the other project', async (t) => {
  const m = await loop(t, 'simple', 'team');
  await press(byText(m.box, 'button', 'Add a person'));
  await type(find(form(m, 'Add a person'), (n) => n.nodeName === 'INPUT')!, 'Kim');
  await m.go('p2');
  assert.ok(form(m, 'Add a person') === undefined);
  assert.deepEqual(writes(m), []);
});

test('the open test settings do not follow to the other project', async (t) => {
  const m = await loop(t, 'advanced');
  await press(find(m.box, (n) => n.attributes['aria-label'] === 'Change how it is tested'));
  await type(labelled(form(m, 'Test settings'), 'Quick checks, one command per line'), 'npm test');
  await m.go('p2');
  assert.ok(form(m, 'Test settings') === undefined);
  assert.deepEqual(writes(m), []);
});

test("the other project shows its own approvals while a save is held back, and a tick there is built on them", async (t) => {
  const m = await loop(t);
  const release = held(m, '/api/projects/p1/approvals', (body) => { m.state.approvals.p1 = body.approvals; });
  m.net.on('PATCH /api/projects/p2/approvals', (body) => { m.state.approvals.p2 = body.approvals; return {}; });
  await tick(m, 'Every change');
  await m.go('p2');
  assert.deepEqual(ticked(m), ['Changes in a sensitive area']);
  assert.equal(saving(m, 'What waits for your OK'), false);
  const settle = screenSettler(m.box, { quietMs: 40 });
  await tick(m, 'High-risk changes');
  await settle();
  assert.deepEqual(writes(m), [
    { method: 'PATCH', path: '/api/projects/p1/approvals', body: { approvals: ['every_change', 'high_risk'] } },
    { method: 'PATCH', path: '/api/projects/p2/approvals', body: { approvals: ['high_risk', 'sensitive_area'] } },
  ]);
  await release();
  assert.ok(byText(m.box, 'button', 'Undo'), "the first project's save still offers Undo");
  await m.go('p1');
  assert.deepEqual(ticked(m), ['Every change', 'High-risk changes']);
});

test('the other project shows its own stage while a save is held back, and "Saving…" shows only during it', async (t) => {
  const m = await loop(t);
  const release = held(m, '/api/projects/p1', (body) => { m.state.stage.p1 = body.stage; });
  assert.equal(saving(m, 'Stage and risk'), false);
  await choose(radio(m, 'prototype'));
  assert.equal(saving(m, 'Stage and risk'), true);
  await m.go('p2');
  assert.deepEqual(stageShown(m), ['maintained']);
  assert.equal(saving(m, 'Stage and risk'), false);
  assert.deepEqual(writes(m), [{ method: 'PATCH', path: '/api/projects/p1', body: { stage: 'prototype' } }]);
  await release();
  assert.ok(m.view().includes('Changed how careful the loop is.'));
  await m.go('p1');
  assert.deepEqual(stageShown(m), ['prototype']);
  assert.equal(saving(m, 'Stage and risk'), false);
});

test('"Saving…" in "Stage and risk" goes when the save has ended', async (t) => {
  const m = await loop(t);
  const release = held(m, '/api/projects/p1', (body) => { m.state.stage.p1 = body.stage; });
  await choose(radio(m, 'prototype'));
  assert.equal(saving(m, 'Stage and risk'), true);
  await release();
  assert.equal(saving(m, 'Stage and risk'), false);
  assert.deepEqual(stageShown(m), ['prototype']);
});

test('reading the same project again keeps an open form and its text', async (t) => {
  const m = await loop(t);
  openStream();
  await m.settle();
  await press(byText(m.box, 'button', 'Add an area'));
  await type(labelled(form(m, 'Add an area'), 'Name'), 'login');
  const reads = () => m.net.sent.filter((s) => s.path === '/api/projects/p1/areas').length;
  const before = reads();
  await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  assert.ok(reads() > before, 'read again');
  assert.equal(props(labelled(form(m, 'Add an area'), 'Name')).value, 'login');
});
