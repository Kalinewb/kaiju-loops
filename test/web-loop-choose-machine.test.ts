// 'Choose a machine' under 'Loops' on a project's page: there only for a finished project with no machine, and a press
// leads to 'Runs on' in the project's details on its Settings page, sending nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, filled, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';

const { LoopScreen, LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const STORED = { repo_url: 'https://example.test/app.git', main_branch: 'main', release_branch: null as string | null, name: 'App', machine_id: null as string | null, stage: 'development', owner_only_paths: ['docs/'] };
const MACHINES = [{ value: 'm1', label: 'Old laptop' }, { value: 'm2', label: 'New tower' }];
const row = (id: string, name: string) => ({
  id, project_id: 'p1', name, job: 'build', wakes: 'continuous', wakes_arg: null, state: 'stopped', asked: false,
  reason: { code: 'loop_no_machine', tech: 'No machine is chosen.', plain: 'It cannot start yet: no machine is chosen for this project. Choose one first.' },
});

interface Options { machine?: string | null; setup?: string; machines?: typeof MACHINES; rows?: number; loops?: () => object | Promise<object>; projects?: () => object | Promise<object>; /** Requests the test keeps waiting on purpose. */ held?: () => number }

async function loop(t: TestContext, o: Options = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([
    { path: '/loop/:project', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) },
    { path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen), createElement(ToastHost)) },
  ], { initialEntries: ['/loop/p1'] });
  const m = await mount(t, () => createElement(Later));
  const state = { machine: o.machine === undefined ? null : o.machine };
  const setup = o.setup ?? 'ready';
  const projects = () => ({ projects: [{ id: 'p1', setup_state: setup, values: { ...STORED, machine_id: state.machine } }], choices: { machines: o.machines ?? MACHINES } });
  m.net.on('GET /api/loops', o.loops ?? (() => ({ loops: [{ project_id: 'p1', name: 'App', setup_state: setup, machine: state.machine && 'Old laptop' }] })));
  m.net.on('GET /api/projects', o.projects ?? projects);
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: Array.from({ length: o.rows ?? 1 }, (_, i) => row(i ? `l${i}` : 'p1', `Loop ${i}`)) }));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  // Made before the page is drawn, so it sees every read and knows which are held back.
  const settle = screenSettler(m.box, { quietMs: 40, held: o.held });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await settle();
  const go = async (to: string) => { await act(async () => { await router.navigate(to); }); await settle(); };
  return { ...m, settle, state, projects, go, at: () => router.state.location.pathname };
}
type M = Awaited<ReturnType<typeof loop>>;

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const section = (m: M, title: string) => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === title))!;
const buttons = (m: M) => all(m.box, 'BUTTON').filter((b) => b.textContent === 'Choose a machine');
const toggle = (m: M) => all(section(m, 'The project'), 'BUTTON').find((b) => b.textContent.endsWith('the project details'))!;
const runsOn = (m: M) => {
  const s = section(m, 'The project');
  const l = find(s, (n) => n.nodeName === 'LABEL' && n.textContent === 'Runs on');
  return l && find(s, (n) => n.attributes.id === (l.attributes.for ?? props(l).htmlFor));
};
const focused = (m: M) => (m.box.ownerDocument as any).activeElement as Node_ | null;
const choose = async (m: M) => { await press(buttons(m)[0]); await m.settle(); };
const writes = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');

test('one button for the section, above the rows, not filled, also with three loops', async (t) => {
  for (const rows of [1, 3]) {
    await t.test(`${rows}`, async (t) => {
      const m = await loop(t, { rows });
      assert.equal(buttons(m).length, 1);
      const nodes = section(m, 'Loops').all() as Node_[];
      assert.ok(nodes.indexOf(buttons(m)[0]) > nodes.findIndex((n) => n.nodeName === 'H2'));
      assert.ok(nodes.indexOf(buttons(m)[0]) < nodes.findIndex((n) => n.nodeName === 'UL'));
      assert.equal(filled(m.box).includes(buttons(m)[0]), false);
    });
  }
});

test('a press opens the details, puts the keyboard on Runs on and sends nothing', async (t) => {
  const m = await loop(t);
  await choose(m);
  assert.equal(m.at(), '/loop/p1/settings');
  assert.equal(toggle(m).attributes['aria-expanded'], 'true');
  assert.ok(focused(m) === runsOn(m), 'the keyboard is not on Runs on');
  assert.equal(dialogs(m.box).length, 0);
  assert.deepEqual(writes(m), []);
});

test('choosing there sends only machine_id, offers Undo, and the button goes while the keyboard stays', async (t) => {
  const m = await loop(t);
  m.net.on('PATCH /api/projects/p1', () => {
    m.state.machine = 'm1';
    return new Response('{}', { status: 200, headers: { 'x-change-id': 'c7' } });
  });
  await choose(m);
  const list = runsOn(m)!;
  await act(async () => props(list).onChange({ target: { value: 'm1' } }));
  // The lists read again 60 ms after a change, longer than settle waits for.
  await act(() => new Promise<void>((done) => setTimeout(done, 120)));
  await m.settle();
  assert.deepEqual(writes(m).map((s) => [s.method, s.path, s.body]), [['PATCH', '/api/projects/p1', { machine_id: 'm1' }]]);
  assert.ok(byText(m.box, 'button', 'Undo'));
  assert.equal(buttons(m).length, 0);
  assert.ok(focused(m) === list, 'the keyboard moved');
  await m.go('/loop/p1');
  assert.ok(section(m, 'Loops'));
  assert.equal(buttons(m).length, 0);
});

test('with no machine joined the keyboard goes to the heading, with the way to add one shown', async (t) => {
  const m = await loop(t, { machines: [] });
  await choose(m);
  const heading = byText(section(m, 'The project'), 'h2', 'The project')!;
  assert.ok(focused(m) === heading, 'the keyboard is not on the heading');
  assert.equal(heading.tabIndex, -1);
  assert.ok(section(m, 'The project').textContent.includes('No machine has joined yet.'));
});

test('with the details opened on an earlier visit a press opens them again and moves the keyboard', async (t) => {
  const m = await loop(t);
  await m.go('/loop/p1/settings');
  await press(toggle(m));
  await m.settle();
  assert.ok(focused(m) === toggle(m));
  await m.go('/loop/p1');
  await choose(m);
  assert.equal(toggle(m).attributes['aria-expanded'], 'true');
  assert.ok(focused(m) === runsOn(m), 'the keyboard is not on Runs on');
});

/** A read that stays unanswered until `answer` is called, then says what `give` gives. */
function holding(give: () => object) {
  let answer: () => void = () => {};
  let waiting = 0;
  let answered = false;
  const released = new Promise<void>((done) => { answer = () => { answered = true; waiting = 0; done(); }; });
  return { read: async () => { if (!answered) waiting = 1; await released; return give(); }, answer: () => answer(), held: () => waiting };
}

test('a press before the projects are read is done once they are', async (t) => {
  const slow = holding(() => ({ projects: [{ id: 'p1', setup_state: 'ready', values: STORED }], choices: { machines: MACHINES } }));
  const m = await loop(t, { projects: slow.read, held: slow.held });
  await press(buttons(m)[0]);
  assert.ok(section(m, 'The project') === undefined, 'the projects were read already');
  await act(async () => slow.answer());
  await m.settle();
  assert.equal(toggle(m).attributes['aria-expanded'], 'true');
  assert.ok(focused(m) === runsOn(m), 'the keyboard is not on Runs on');
});

test('no button with a machine chosen or an unfinished setup', async (t) => {
  for (const [name, o] of [['chosen', { machine: 'm1' }], ['unfinished', { setup: 'setting_up' }]] as const) {
    await t.test(name, async (t) => {
      const m = await loop(t, o);
      assert.ok(section(m, 'Loops'));
      assert.equal(buttons(m).length, 0);
    });
  }
});

test('no button before the loops are read', async (t) => {
  const slow = holding(() => ({ loops: [{ project_id: 'p1', name: 'App', setup_state: 'ready', machine: null }] }));
  const m = await loop(t, { loops: slow.read, held: slow.held });
  assert.ok(section(m, 'Loops'));
  assert.equal(buttons(m).length, 0);
  await act(async () => slow.answer());
  await m.settle();
  assert.equal(buttons(m).length, 1);
});
