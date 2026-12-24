// The Loops screen: one card per project, Start and Stop with Undo, Finish the setup, the Runs on choice, no machine at
// all, a refusal in the server's words, one filled button, and no ids in Simple.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, filled, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const READY = w('loop_stopped_ready', 'stopped · setup complete', 'Stopped: ready to start.');
const RUNNING = w('loop_running', 'running · 2 engineers', 'Running: 2 engineers are at work.');
const entry = (id: string, name: string, o: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: id, name, stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: 'Laptop', reason: READY, ...o,
});
const MACHINES = [{ value: 'm1', label: 'Laptop' }, { value: 'm2', label: 'Server' }];

async function loops(t: TestContext, list: LoopEntry[], o: { machines?: { value: string; label: string }[]; mode?: 'simple' | 'advanced'; failFirst?: boolean } = {}) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: o.mode ?? 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  let failed = !o.failFirst;
  m.net.on('GET /api/loops', () => { if (!failed) { failed = true; return json(500, { error: 'The loops could not be read.' }); } return { loops: list }; });
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: o.machines ?? MACHINES } }));
  // The screen is opened once the fake server has its answers.
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  return m;
}
const button = (m: { box: Node_ }, label: string) => byText(m.box, 'button', label);
const posts = (m: { net: { sent: { method: string; path: string; body: any }[] } }) => m.net.sent.filter((s) => s.method !== 'GET').map((s) => [s.method, s.path, s.body]);

test('one card per project: name, stage in words, machine, and the state with its reason', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch', { state: 'running', reason: RUNNING }), entry('p2', 'Kaiju Planner', { stage: 'maintained', machine: 'Server' })]);
  const view = m.view();
  for (const s of ['Notch', 'In development', 'Runs on Laptop', 'Running: 2 engineers are at work.', 'Kaiju Planner', 'Maintained', 'Runs on Server', 'Stopped: ready to start.']) assert.ok(view.includes(s), s);
  assert.equal(view.includes('No loops yet.'), false);
  assert.equal(dialogs(m.box).length, 0);
  assert.ok(view.includes('Add a project'));
});

test('Start acts at once, sends the start, offers Undo, and Undo goes through /api/undo', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch')]);
  m.net.on('POST /api/loops/p1/start', () => new Response(JSON.stringify(entry('p1', 'Notch', { state: 'running' })), { status: 200, headers: { 'x-change-id': 'c1' } }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await press(button(m, 'Start')); await m.settle();
  assert.deepEqual(posts(m), [['POST', '/api/loops/p1/start', {}]]);
  assert.match(m.view(), /Notch is running\./);
  assert.equal(dialogs(m.box).length, 0);
  await press(button(m, 'Undo')); await m.settle();
  assert.deepEqual(posts(m).at(-1), ['POST', '/api/undo/c1', {}]);
});

test('a running loop offers Stop, which sends the stop and offers Undo', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch', { state: 'running', reason: RUNNING })]);
  assert.equal(button(m, 'Start'), undefined);
  m.net.on('POST /api/loops/p1/stop', () => new Response(JSON.stringify(entry('p1', 'Notch', { state: 'stopped' })), { status: 200, headers: { 'x-change-id': 'c2' } }));
  await press(button(m, 'Stop')); await m.settle();
  assert.deepEqual(posts(m), [['POST', '/api/loops/p1/stop', {}]]);
  assert.match(m.view(), /Notch is stopped\./);
  assert.ok(button(m, 'Undo'));
});

test('a project whose setup is not finished links to the setup and has no Start', async (t) => {
  const m = await loops(t, [entry('p1', 'Draft', { setup_state: 'setting_up', machine: null, reason: w('loop_setting_up', 'setting up · not started', 'Being set up. Finish the setup, then start it.') })]);
  const link = byText(m.box, 'a', 'Finish the setup');
  assert.ok(link);
  assert.equal(link!.attributes.href, '/setup?project=p1');
  assert.equal(button(m, 'Start'), undefined);
});

test('with no machine chosen the card says so and Runs on saves the choice through the project, with Undo', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch', { machine: null })]);
  assert.match(m.view(), /No machine is chosen for this project yet\./);
  assert.equal(button(m, 'Start'), undefined);
  const select = find(m.box, (n) => n.nodeName === 'SELECT')!;
  assert.ok(select);
  assert.ok(m.view().includes('Runs on'));
  assert.deepEqual((select.all() as Node_[]).filter((n) => n.nodeName === 'OPTION').map((n) => n.textContent), ['Choose a machine', 'Laptop', 'Server']);
  m.net.on('PATCH /api/projects/p1', () => new Response(JSON.stringify({ id: 'p1' }), { status: 200, headers: { 'x-change-id': 'c3' } }));
  await act(async () => { props(select).onChange({ target: { value: 'm2' }, currentTarget: select }); });
  await m.settle();
  assert.deepEqual(posts(m), [['PATCH', '/api/projects/p1', { machine_id: 'm2' }]]);
  assert.match(m.view(), /Notch now runs on Server\./);
  assert.ok(button(m, 'Undo'));
});

test('with no machine at all it says no machine has joined yet, and shows no empty list', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch', { machine: null })], { machines: [] });
  assert.match(m.view(), /No machine has joined yet\./);
  assert.equal(find(m.box, (n) => n.nodeName === 'SELECT'), undefined);
});

test('a refusal is shown in the server\'s words and the card stays', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch')]);
  m.net.on('POST /api/loops/p1/start', () => json(400, { error: 'Choose the machine this project runs on before you start its loop. Nothing was changed.' }));
  await press(button(m, 'Start')); await m.settle();
  assert.match(m.view(), /Choose the machine this project runs on before you start its loop\. Nothing was changed\./);
  assert.ok(button(m, 'Start'));
});

test('only one button is filled: Start on the first loop that can start, otherwise Add a project', async (t) => {
  const two = await loops(t, [entry('p1', 'Notch'), entry('p2', 'Kaiju')]);
  const f = filled(two.box);
  assert.equal(f.length, 1);
  assert.equal(f[0].textContent.trim(), 'Start');
  assert.ok(f[0] === (two.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Start')[0]);
});

test('with nothing to start the one filled button is Add a project', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch', { state: 'running', reason: RUNNING }), entry('p2', 'Draft', { setup_state: 'setting_up', machine: null })]);
  const f = filled(m.box);
  assert.equal(f.length, 1);
  assert.equal(f[0].textContent.trim(), 'Add a project');
});

test('with no projects the empty state keeps its words and its one filled button', async (t) => {
  const m = await loops(t, []);
  assert.match(m.view(), /No loops yet\./);
  assert.match(m.view(), /A loop is a team working on one project\./);
  assert.equal(filled(m.box).length, 1);
});

test('a failed read says why and Try again reads it again', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch')], { failFirst: true });
  assert.match(m.view(), /The loops could not be read\./);
  await press(button(m, 'Try again')); await m.settle();
  assert.match(m.view(), /Notch/);
});

test('Simple mode shows no ids, Advanced shows the technical wording first', async (t) => {
  const simple = await loops(t, [entry('proj-abc-123', 'Notch')]);
  assert.equal(simple.view().includes('proj-abc-123'), false);
  assert.equal(simple.view().includes('stopped · setup complete'), false);
});

test('Advanced shows the technical wording', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch')], { mode: 'advanced' });
  assert.ok(m.view().includes('stopped · setup complete'));
});
