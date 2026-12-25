// An empty "Runs on" list says what to do next on the Loop page too, and Add a project offers the draft's own machines
// when the server sends it a list, else the shared ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, eventSources, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const LINE = 'No machine has joined yet. Add one on the Machines page, then choose it under "Runs on".';
const LAPTOP = { value: 'm1', label: 'My laptop' };
const TOWER = { value: 'm2', label: 'New tower' };
const SAMPLE = { value: 's1', label: 'Sample machine' };
const STORED = { repo_url: 'https://example.test/app.git', main_branch: 'main', release_branch: null, name: 'App', machine_id: null as string | null, stage: 'development', owner_only_paths: [] };
const MODES = ['simple', 'advanced'] as const;
type Mode = (typeof MODES)[number];
type Machines = (typeof LAPTOP)[];

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
function runsOn(box: Node_) {
  const l = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === 'Runs on');
  const c = l && find(box, (n) => n.attributes.id === (l.attributes.for ?? props(l).htmlFor));
  assert.ok(c, 'no control named "Runs on"');
  return c;
}
const offered = (box: Node_) => all(runsOn(box), 'OPTION').map((o) => o.textContent);

async function draw(t: TestContext, path: string, at: string, screen: () => React.ReactElement, mode: Mode, view: 'guided' | 'all', serve: (m: Mounted) => void) {
  let show: () => void = () => {};
  const router = createMemoryRouter([{ path, element: createElement(Fragment, null, createElement(screen), createElement(ToastHost)) }], { initialEntries: [at] });
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  serve(m);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: view }); show(); });
  await m.settle();
  return m;
}

/** The "The project" section of the Loop page, its details still closed. */
async function loopPage(t: TestContext, mode: Mode, o: { machine_id?: string; machines: () => Machines }) {
  const stored = { ...STORED, machine_id: o.machine_id ?? null };
  const m = await draw(t, '/loop/:project/settings', '/loop/p1/settings', LoopSettingsScreen, mode, 'all', (m) => {
    m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', setup_state: 'ready', values: { ...stored } }], choices: { machines: o.machines() } }));
    m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
    m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
    m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
    m.net.on('PATCH /api/projects/p1', () => {
      stored.machine_id = 'm1';
      return new Response('{}', { status: 200, headers: { 'x-change-id': 'c1' } });
    });
  });
  const section = all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === 'The project'))!;
  const toggle = async () => {
    await press(all(section, 'BUTTON').find((b) => b.textContent.endsWith('the project details'))!);
    await m.settle();
  };
  return { m, section, toggle };
}

for (const mode of MODES) {
  test(`${mode}: on the Loop page with no machine the open details say what to do next`, async (t) => {
    const { section, toggle } = await loopPage(t, mode, { machines: () => [] });
    assert.ok(!section.textContent.includes(LINE), section.textContent);
    await toggle();
    assert.ok(section.textContent.includes(LINE), section.textContent);
    assert.equal(byText(section, 'a', 'Machines page')!.attributes.href, '/loops/machines');
    const line = all(section, 'P').find((p) => p.textContent === LINE)!;
    assert.equal(line.attributes.role, undefined);
    assert.ok(section.textContent.indexOf(LINE) < section.textContent.indexOf('Where is the code?'), 'the line is not above the fields');
    assert.deepEqual(offered(section), ['Not chosen yet']);
    await toggle();
    assert.ok(!section.textContent.includes(LINE), section.textContent);
  });

  test(`${mode}: the line goes when a machine joins, and the machine can be chosen`, async (t) => {
    let machines: Machines = [];
    const { m, section, toggle } = await loopPage(t, mode, { machines: () => machines });
    await act(async () => { openStream(); });
    await toggle();
    assert.ok(section.textContent.includes(LINE), section.textContent);
    machines = [LAPTOP];
    await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'machines' }) }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    await m.settle();
    assert.ok(!section.textContent.includes('No machine has joined'), section.textContent);
    await act(async () => { props(runsOn(section)).onChange({ target: { value: 'm1' } }); });
    await m.settle();
    assert.deepEqual(m.net.sent.filter((s) => s.method === 'PATCH').map((s) => s.body), [{ machine_id: 'm1' }]);
  });

  for (const [name, o] of [
    ['a machine to choose', { machines: () => [LAPTOP] }],
    ['a chosen machine', { machine_id: 'm9', machines: () => [] as Machines }],
  ] as const) {
    test(`${mode}: no line on the Loop page with ${name}`, async (t) => {
      const { section, toggle } = await loopPage(t, mode, o);
      await toggle();
      assert.ok(runsOn(section));
      assert.ok(!section.textContent.includes('No machine has joined'), section.textContent);
    });
  }
}

/** Add a project on a resumed draft, brought to where "Runs on" is. */
async function setupPage(t: TestContext, mode: Mode, view: 'guided' | 'all', o: { shared: Machines; own?: Machines; machine_id: string }) {
  const draft = { id: 'p2', name: 'App', setup_state: 'setting_up', values: { ...STORED, machine_id: o.machine_id }, ...(o.own && { machines: o.own }) };
  const m = await draw(t, '/setup', '/setup', SetupScreen, mode, view, (m) => {
    m.net.on('GET /api/projects', () => ({ projects: [draft], choices: { machines: o.shared } }));
  });
  if (view === 'guided') {
    for (let step = 0; step < 2; step++) {
      await act(async () => props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }));
      await m.settle();
    }
  }
  return m;
}

for (const mode of MODES) {
  for (const view of ['guided', 'all'] as const) {
    test(`${mode}, ${view}: a draft with its own list is offered exactly that list, by name`, async (t) => {
      const m = await setupPage(t, mode, view, { shared: [LAPTOP], own: [TOWER, SAMPLE], machine_id: 's1' });
      assert.deepEqual(offered(m.box).filter((n) => n !== 'Not chosen yet'), ['New tower', 'Sample machine']);
      assert.equal(props(runsOn(m.box)).value, 's1');
      assert.ok(!m.view().includes('The current choice'), m.view());
    });

    test(`${mode}, ${view}: a draft without its own list is offered the shared one`, async (t) => {
      const m = await setupPage(t, mode, view, { shared: [LAPTOP, TOWER], machine_id: 'm2' });
      assert.deepEqual(offered(m.box).filter((n) => n !== 'Not chosen yet'), ['My laptop', 'New tower']);
      assert.equal(props(runsOn(m.box)).value, 'm2');
    });

    test(`${mode}, ${view}: a sample machine of its own is not a machine that joined`, async (t) => {
      const m = await setupPage(t, mode, view, { shared: [], own: [SAMPLE], machine_id: 's1' });
      assert.ok(m.view().includes(LINE), m.view());
      assert.deepEqual(offered(m.box).filter((n) => n !== 'Not chosen yet'), ['Sample machine']);
    });
  }
}
