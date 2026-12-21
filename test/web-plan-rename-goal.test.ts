// Plan: "Rename" on a goal. Each goal row has a plain "Rename: <title>" button that opens one labelled input with the
// current title, Save and Cancel. Saving a new title sends one PATCH and offers Undo with the server's note; a blank or
// unchanged title and Cancel send nothing; a refusal keeps the form open with what was typed. One row is open at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, eventSources, filled, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { PlanLists } = await import('../web/src/screens/plan/PlanLists.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: '1/4 tasks merged', plain: '1 of 4 tasks merged' }, merged: 1, total: 4 });
const WITH: Plan = { goals: [goal('g1', 'Live board'), goal('g/2', 'Run records')], ideas: [], projects: [{ id: 'p1', name: 'Notch' }] };
const done = (changeId: string | null, plain: string) => ({ changeId, note: { code: 'goal_renamed', tech: `tech: ${plain}`, plain } });

async function plan(t: TestContext) {
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on('GET /api/plan', () => WITH);
  m.net.on('GET /api/queue', () => ({ tasks: [] }));
  openStream();
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'plan' }) }); });
  await m.settle();
  const button = (label: string) => byText(m.box, 'button', label);
  const rename = (title: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === `Rename: ${title}`);
  const forms = () => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'FORM' && n.textContent.includes('Save'));
  const input = () => (forms()[0]?.all() as Node_[] | undefined)?.find((n) => n.nodeName === 'INPUT');
  const type = (value: string) => act(async () => { props(input()!).onChange({ target: { value }, currentTarget: { value } }); });
  const save = async () => { await act(async () => { props(forms()[0]).onSubmit({ preventDefault() {} }); }); await m.settle(); };
  const patches = () => m.net.sent.filter((s) => s.method === 'PATCH').map((s) => [s.path, s.body]);
  return { ...m, button, rename, forms, input, type, save, patches };
}

test('every goal row has a Rename button and PlanLists without onRename draws none', async (t) => {
  const m = await plan(t);
  assert.ok(m.rename('Live board'));
  assert.ok(m.rename('Run records'));
  assert.equal(m.rename('Live board')!.attributes['data-variant'], 'plain');
  assert.match(m.rename('Live board')!.attributes.class, /\bmin-h-target\b/);
  const bare = await mount(t, () => createElement(PlanLists, { goals: WITH.goals, queue: [], ideas: [], projects: [], onMove: async () => done(null, 'x'), onTop: async () => done(null, 'x'), onShape: async () => done(null, 'x'), onDrop: async () => done(null, 'x'), onUndo: async () => ({}) }));
  assert.equal(bare.view().includes('Rename'), false);
});

test('pressing Rename shows the input with the current title, Save and Cancel; the row stays visible', async (t) => {
  const m = await plan(t);
  assert.equal(m.forms().length, 0);
  await press(m.rename('Live board'));
  assert.equal(m.forms().length, 1);
  assert.ok(m.view().includes('New name'));
  assert.equal(props(m.input()!).value, 'Live board');
  assert.match(m.button('Save')!.attributes.class, /\bmin-h-target\b/);
  assert.equal(m.button('Save')!.attributes['data-variant'], 'plain');
  assert.ok(m.button('Cancel'));
  assert.ok(m.view().includes('1 of 4 tasks merged'));
  assert.equal(dialogs(m.box).length, 0);
  assert.deepEqual(filled(m.box).length, 0, 'no filled button is added');
});

test('Save sends one PATCH with the trimmed title, closes and offers Undo', async (t) => {
  const m = await plan(t);
  m.net.on('PATCH /api/goals/g%2F2', () => done('c1', 'Goal renamed.'));
  await press(m.rename('Run records'));
  await m.type('  Run history  ');
  await m.save();
  assert.deepEqual(m.patches(), [['/api/goals/g%2F2', { title: 'Run history' }]]);
  assert.equal(m.forms().length, 0);
  assert.match(m.view(), /Goal renamed\./);
  assert.equal(dialogs(m.box).length, 0);
  m.net.on('POST /api/undo/c1', () => ({ ok: true, changeId: 'c2' }));
  await press(m.button('Undo')); await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c1'));
});

test('a note without a change shows a plain toast and no Undo', async (t) => {
  const m = await plan(t);
  m.net.on('PATCH /api/goals/g1', () => ({ changeId: null, note: { code: 'goal_same_name', tech: 'tech same', plain: 'That is already its name.' } }));
  await press(m.rename('Live board'));
  await m.type('Live board 2');
  await m.save();
  assert.match(m.view(), /That is already its name\./);
  assert.equal(m.button('Undo'), undefined);
  assert.equal(m.forms().length, 0);
});

test('a blank or unchanged title sends nothing and closes; Cancel sends nothing and closes', async (t) => {
  const m = await plan(t);
  await press(m.rename('Live board'));
  await m.type('   ');
  await m.save();
  assert.equal(m.forms().length, 0);
  await press(m.rename('Live board'));
  await m.type('  Live board ');
  await m.save();
  assert.equal(m.forms().length, 0);
  await press(m.rename('Live board'));
  await m.type('Something else');
  await press(m.button('Cancel'));
  assert.equal(m.forms().length, 0);
  assert.deepEqual(m.patches(), []);
});

test('a refusal keeps the form open with the typed text and shows the server\'s sentence', async (t) => {
  const m = await plan(t);
  const why = 'A goal needs a title of 1 to 200 characters.';
  m.net.on('PATCH /api/goals/g1', () => json(400, { error: why }));
  await press(m.rename('Live board'));
  await m.type('x'.repeat(300));
  await m.save();
  assert.ok(m.view().includes(why));
  assert.equal(m.forms().length, 1);
  assert.equal(props(m.input()!).value, 'x'.repeat(300));
  assert.equal(m.button('Undo'), undefined);
  assert.equal(dialogs(m.box).length, 0);
});

test('opening a second row\'s Rename closes the first', async (t) => {
  const m = await plan(t);
  await press(m.rename('Live board'));
  await press(m.rename('Run records'));
  assert.equal(m.forms().length, 1);
  assert.equal(props(m.input()!).value, 'Run records');
});
