// Plan: an open part says how many of its tasks are merged, in the wording of the person's mode, and reads it again after a merge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan, PlanItem, PlanItems } from '../shared/plan.ts';

const { setMe } = await import('../web/src/lib/me.ts');
const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { SCOPE_KEY } = await import('../web/src/lib/scope.ts');

const item = (id: string, text: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state: 'open', dropSuggested: null, createdAt: 1, ...more });
const A = item('a/1', 'Sign in');
const B = item('b', 'Sign out', { askedBy: 'ai' });
const C = item('c', 'Reports', { slice: 2 });
const D = item('d', 'Never lose data', { kind: 'promise', slice: null });
const E = item('e', 'No phone app', { kind: 'not_included', slice: null });
const ITEMS: PlanItems = { items: [A, B, C, D, E], dropped: [] };
const goal = { id: 'g1', title: 'Live board', project: 'Notch', progress: { tech: 'none', plain: 'Not started' }, merged: 0, total: 0 };
const one = [{ id: 'p1', name: 'Notch' }];
const ADDRESS = '/api/projects/p1/plan-items';
const done = () => ({ changeId: 'c1', note: { code: 'plan_item_changed', tech: 'plan item changed (tech)', plain: 'The plan is changed.' } });

interface Options { items?: PlanItems; goals?: Plan['goals']; projects?: Plan['projects']; saved?: Record<string, string>; advanced?: boolean; answer?: () => Response | object }

async function screen(t: TestContext, o: Options = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const me = o.advanced ? { user: { id: 'u1', name: 'Owner' }, mode: 'advanced' as const, setup: 'guided' as const } : undefined;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved: o.saved, me });
  let now = o.items ?? ITEMS;
  const projects = o.projects ?? one;
  const plan = (): Plan => ({ goals: o.goals ?? [goal], ideas: [], projects });
  m.net.on('GET /api/projects', () => ({ projects: projects.map((p) => ({ id: p.id, values: { name: p.name } })), choices: { machines: [] } }));
  for (const q of ['', '?project=p1']) {
    m.net.on(`GET /api/plan${q}`, plan);
    m.net.on(`GET /api/queue${q}`, () => ({ tasks: [] }));
  }
  m.net.on(`GET ${ADDRESS}`, o.answer ?? (() => now));
  // `mount` does not read the person, so their mode is set here.
  if (me) await act(async () => setMe(me));
  openStream();
  const later = async () => {
    // A read that a change asks for starts a moment later.
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await m.settle();
  };
  await act(async () => { refreshAll(); });
  await later();
  const root = m.box as Node_;
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const button = (words: string) => byText(root, 'button', words);
  const click = async (b: Node_ | undefined) => { await press(b); await later(); };
  const answers = (route: string, next: PlanItems) => m.net.on(route, () => { now = next; return done(); });
  const heading = () => find(root, (n) => n.nodeName === 'H2' && n.textContent === 'What the app must have');
  const field = () => {
    const label = find(root, (n) => n.nodeName === 'LABEL' && n.textContent === 'What it should say');
    return label && find(root, (n) => n.nodeName === 'INPUT' && n.attributes.id === (label.attributes.for ?? props(label).htmlFor));
  };
  const type = async (value: string) => { await act(async () => { props(field()!).onChange({ target: { value } }); }); };
  /** Sends the form without waiting for the answer. */
  const send = async () => {
    const form = find(root, (n) => n.nodeName === 'FORM' && n.textContent.includes('What it should say'))!;
    await act(async () => { props(form).onSubmit({ preventDefault() {}, currentTarget: form }); });
  };
  const submit = async () => { await send(); await later(); };
  const changes = () => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path, s.body]);
  const asked = () => m.net.sent.filter((s) => s.path.includes('plan-items') && s.method === 'GET').length;
  return { ...m, root, labelled, button, click, answers, heading, field, type, send, submit, changes, asked, later };
}

const PROGRESS = { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' };
const WITH: PlanItems = { items: [{ ...A, progress: PROGRESS }, B], dropped: [] };

for (const advanced of [false, true]) {
  test(`the part's row says how far it is (${advanced ? 'Advanced' : 'Simple'})`, async (t) => {
    const m = await screen(t, { advanced, items: WITH });
    const [shown, other] = advanced ? [PROGRESS.tech, PROGRESS.plain] : [PROGRESS.plain, PROGRESS.tech];
    assert.equal(m.view().split(shown).length, 2);
    assert.equal(m.view().includes(other), false);
    assert.match(m.view(), new RegExp(`Sign inYou asked for this${shown}Change`));
  });
}

test('a row without a figure reads as before', async (t) => {
  const m = await screen(t, { items: WITH });
  assert.match(m.view(), /Sign outThe AI added thisChange/);
});

test('a stream message "tasks" reads the figure again, and an open form keeps its text', async (t) => {
  let now = WITH;
  const m = await screen(t, { answer: () => now });
  await m.click(m.labelled('Change: Sign in'));
  await m.type('Sign in with a link');
  const before = m.asked();
  now = { ...WITH, items: [{ ...A, progress: { tech: '2/4 tasks merged', plain: '2 of 4 tasks merged' } }, B] };
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'tasks' }) }); });
  await m.later();
  assert.ok(m.asked() > before);
  assert.match(m.view(), /2 of 4 tasks merged/);
  assert.equal(m.view().includes('1 of 4 tasks merged'), false);
  assert.equal(props(m.field()!).value, 'Sign in with a link');
});
