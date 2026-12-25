// "The project" on the Loop page: folded until asked for, the stored setup fields without the stage, one PATCH with only
// the changed field and Undo, a refusal in the server's words, and nothing at all for a project that is not ready.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const STORED = { repo_url: 'https://example.test/app.git', main_branch: 'main', release_branch: null as string | null, name: 'App', machine_id: 'm1' as string | null, stage: 'development', owner_only_paths: ['docs/'] };
const MACHINES = [{ value: 'm1', label: 'Old laptop' }, { value: 'm2', label: 'New tower' }];
const listed = (values: typeof STORED, setup_state = 'ready', id = 'p1') => ({ projects: [{ id, setup_state, values }], choices: { machines: MACHINES } });

async function loop(t: TestContext, o: { mode?: 'simple' | 'advanced'; values?: Partial<typeof STORED>; answer?: () => Response | object } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/settings'] });
  const m = await mount(t, () => createElement(Later));
  const state = { stored: { ...STORED, ...o.values } };
  m.net.on('GET /api/projects', o.answer ?? (() => listed(state.stored)));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return { ...m, state };
}
type M = Awaited<ReturnType<typeof loop>>;

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const section = (m: M) => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === 'The project'))!;
const toggle = (m: M) => all(section(m), 'BUTTON').find((b) => b.textContent.endsWith('the project details'))!;
const open = async (m: M) => { await press(toggle(m)); await m.settle(); };
/** The control under a field's label. */
const control = (m: M, label: string) => {
  const l = find(section(m), (n) => n.nodeName === 'LABEL' && n.textContent === label);
  return l && find(section(m), (n) => n.attributes.id === (l.attributes.for ?? props(l).htmlFor))!;
};
const LABELS = ['Where is the code?', 'Main line', 'Release branch', 'Name', 'Runs on', 'Files only you may change'];
const shown = (m: M) => LABELS.filter((l) => control(m, l));
/** Types into a field and leaves it. */
async function type(m: M, label: string, value: string) {
  await act(async () => props(control(m, label)).onChange({ target: { value } }));
  await act(async () => props(control(m, label)).onBlur({}));
  await m.settle();
}
const pick = async (m: M, value: string) => { await act(async () => props(control(m, 'Runs on')).onChange({ target: { value } })); await m.settle(); };
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH' && s.path === '/api/projects/p1');
/** The lists read again 60 ms after a change, longer than settle waits for. */
const later = async (m: M) => { await act(() => new Promise<void>((done) => setTimeout(done, 120))); await m.settle(); };
const saves = (m: M, change: Partial<typeof STORED>) => m.net.on('PATCH /api/projects/p1', () => {
  Object.assign(m.state, { stored: { ...m.state.stored, ...change } });
  return new Response('{}', { status: 200, headers: { 'x-change-id': 'c7' } });
});

test('it is the last section, folded, with no fields, and the button keeps the keyboard\'s place', async (t) => {
  const m = await loop(t);
  const sections = all(m.box, 'SECTION');
  assert.ok(sections[sections.length - 1] === section(m), 'the project is not the last section');
  assert.equal(toggle(m).textContent, 'Change the project details');
  assert.equal(toggle(m).attributes['aria-expanded'], 'false');
  assert.deepEqual(shown(m), []);
  const button = toggle(m);
  await open(m);
  assert.equal(button.textContent, 'Close the project details');
  assert.equal(button.attributes['aria-expanded'], 'true');
  assert.ok((button.ownerDocument as any).activeElement === button, 'the keyboard moved away from the button');
  await open(m);
  assert.deepEqual(shown(m), []);
  assert.equal(m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/projects').length, 1);
});

test('Simple mode opens the address, Name and Runs on with the stored values; the rest waits behind More settings', async (t) => {
  const m = await loop(t);
  await open(m);
  assert.equal(dialogs(m.box).length, 0);
  assert.deepEqual(shown(m), ['Where is the code?', 'Name', 'Runs on']);
  assert.equal(props(control(m, 'Where is the code?')).value, STORED.repo_url);
  assert.equal(props(control(m, 'Name')).value, 'App');
  assert.equal(props(control(m, 'Runs on')).value, 'm1');
  assert.equal(byText(section(m), 'button', 'Save'), undefined);
  assert.equal(section(m).textContent.includes('How careful'), false);
  await press(byText(section(m), 'button', 'More settings'));
  assert.deepEqual([...shown(m)].sort(), [...LABELS].sort());
  assert.equal(props(control(m, 'Main line')).value, 'main');
  assert.equal(props(control(m, 'Files only you may change')).value, 'docs/');
  assert.equal(section(m).textContent.includes('How careful'), false);
});

test('Advanced mode shows every field and never the stage', async (t) => {
  const m = await loop(t, { mode: 'advanced' });
  await open(m);
  assert.deepEqual([...shown(m)].sort(), [...LABELS].sort());
  assert.equal(byText(section(m), 'button', 'More settings'), undefined);
  assert.equal(section(m).textContent.includes('How careful'), false);
  assert.equal(all(section(m), 'INPUT').some((n) => props(n).type === 'radio'), false);
});

test('a new name is one PATCH with only the name, and Undo posts the change id', async (t) => {
  const m = await loop(t);
  saves(m, { name: 'Shop' });
  m.net.on('POST /api/undo/c7', () => { m.state.stored = { ...STORED }; return { ok: true }; });
  await open(m);
  await type(m, 'Name', 'Shop');
  assert.deepEqual(patches(m).map((p) => p.body), [{ name: 'Shop' }]);
  assert.ok(m.view().includes("Changed the project's details."));
  await later(m);
  assert.equal(props(control(m, 'Name')).value, 'Shop');
  await press(byText(m.box, 'button', 'Undo'));
  await later(m);
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c7'));
  assert.equal(props(control(m, 'Name')).value, 'App');
});

test('another machine sends only machine_id, and the blank choice is not offered', async (t) => {
  const m = await loop(t);
  saves(m, { machine_id: 'm2' });
  await open(m);
  assert.deepEqual(all(control(m, 'Runs on')!, 'OPTION').map((o) => o.textContent), ['Old laptop', 'New tower']);
  await pick(m, 'm2');
  assert.deepEqual(patches(m).map((p) => p.body), [{ machine_id: 'm2' }]);
  assert.equal(props(control(m, 'Runs on')).value, 'm2');
});

test('with no machine chosen the blank choice is there', async (t) => {
  const m = await loop(t, { values: { machine_id: null } });
  await open(m);
  assert.equal(all(control(m, 'Runs on')!, 'OPTION')[0].textContent, 'Not chosen yet');
});

test('an answer without a change id says "Nothing was changed." and offers no Undo', async (t) => {
  const m = await loop(t);
  m.net.on('PATCH /api/projects/p1', () => ({}));
  await open(m);
  await type(m, 'Name', 'Shop');
  assert.ok(m.view().includes('Nothing was changed.'));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('a 409 shows the server\'s sentence, offers no Undo, and the stored machine is shown again', async (t) => {
  const m = await loop(t);
  const why = 'A task of this project is being worked on. Nothing was changed.';
  m.net.on('PATCH /api/projects/p1', () => json(409, { error: why }));
  await open(m);
  await pick(m, 'm2');
  assert.ok(m.view().includes(why));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.equal(props(control(m, 'Runs on')).value, 'm1');
});

test('an emptied address or name sends nothing and says "Fill this in."', async (t) => {
  for (const label of ['Where is the code?', 'Name']) {
    await t.test(label, async (t) => {
      const m = await loop(t);
      await open(m);
      await type(m, label, '');
      assert.equal(patches(m).length, 0);
      assert.ok(section(m).textContent.includes('Fill this in.'));
    });
  }
});

test('a project still being set up or missing from the list draws no section', async (t) => {
  for (const [name, answer] of [['setting up', () => listed(STORED, 'setting_up')], ['missing', () => listed(STORED, 'ready', 'other')]] as const) {
    await t.test(name, async (t) => {
      const m = await loop(t, { answer });
      assert.ok(section(m) === undefined, 'a section was drawn');
      assert.equal(m.view().includes('project details'), false);
    });
  }
});

test('a failed read draws no section and no alert of its own', async (t) => {
  const why = 'The projects could not be read.';
  const m = await loop(t, { answer: () => json(500, { error: why }) });
  assert.ok(section(m) === undefined, 'a section was drawn');
  // The one alert with these words is Stage and risk's.
  assert.equal((m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert' && n.textContent.includes(why)).length, 1);
});
