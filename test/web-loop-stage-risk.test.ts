// "Stage and risk" on the Loop page: the stored stage chosen among three, a table that says only what the engine's risk
// rules do, one PATCH with Undo, a refusal in the server's words, one column on a narrow screen, and a failed read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, dialogs, find, json, mount, press, props, resize } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopChecksScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { STAGES, rulesFor } = await import('../shared/risk.ts');

const NAMES = { prototype: 'Prototype', development: 'In development', maintained: 'Maintained' };
type Stage = keyof typeof NAMES;
const listed = (stage: Stage, id = 'p1') => ({ projects: [{ id, setup_state: 'ready', values: { stage } }], choices: { machines: [] } });

async function loop(t: TestContext, o: { stored?: Stage; width?: number; answer?: () => Response | object } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/checks', element: createElement(Fragment, null, createElement(LoopChecksScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/checks'] });
  const m = await mount(t, () => createElement(Later), { width: o.width });
  const state = { stored: o.stored ?? 'development' as Stage };
  m.net.on('GET /api/projects', o.answer ?? (() => listed(state.stored)));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return { ...m, state };
}
type M = Awaited<ReturnType<typeof loop>>;

const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const section = (m: M) => all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === 'Stage and risk'))!;
const radio = (m: M, value: Stage) => find(section(m), (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
const checked = (m: M) => STAGES.filter((s) => props(radio(m, s)).checked);
const headings = (m: M) => all(section(m), 'TH').filter((n) => props(n).scope === 'col').map((n) => n.textContent);
/** The table's rows as the row heading and the words under each shown column. */
const rows = (m: M) => all(all(section(m), 'TBODY')[0], 'TR').map((r) => [all(r, 'TH')[0].textContent, ...all(r, 'TD').map((c) => c.textContent)]);
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH' && s.path === '/api/projects/p1');

test('the three cards show, the stored one is chosen, and its column says "Selected"', async (t) => {
  const m = await loop(t, { stored: 'maintained' });
  const view = section(m).textContent;
  for (const s of ['How careful should the loop be?', 'Prototype', 'In development', 'Maintained', 'No review.']) assert.ok(view.includes(s), s);
  assert.deepEqual(checked(m), ['maintained']);
  assert.deepEqual(headings(m), ['Prototype', 'In development', 'MaintainedSelected']);
  assert.equal(all(section(m), 'CAPTION').length, 1);
  assert.equal(dialogs(m.box).length, 0);
});

test('every cell says what the risk rules return for its stage', async (t) => {
  const m = await loop(t);
  const tests = { own: "the change's own", own_and_affected: 'its own and what it touches', full: 'the whole suite' };
  const fails = { keep_going: 'keep going', stop_and_repair: 'stop the line, repair first', stop_and_undo: 'stop, undo the change' };
  const size = { any: 'any', M: 'medium', S: 'small' };
  const review = (s: Stage) => {
    if (rulesFor(s, 'low').review === 'none') return 'none';
    return rulesFor(s, 'high').reviewTier === 'strong' && rulesFor(s, 'low').reviewTier === 'standard' ? 'AI reviewer, a stronger one for high risk' : 'AI reviewer';
  };
  assert.deepEqual(rows(m), [
    ['Tests for each change', ...STAGES.map((s) => tests[rulesFor(s, 'low').tests])],
    ['Review', ...STAGES.map(review)],
    ['Merge', ...STAGES.map(() => 'automatic, unless it waits for your OK')],
    ['When the main line fails', ...STAGES.map((s) => fails[rulesFor(s, 'low').mainLineFails])],
    ['Size of a change', ...STAGES.map((s) => size[rulesFor(s, 'low').maxSize])],
  ]);
});

test('choosing Maintained shows it while saving, sends one PATCH with only the stage, and Undo posts the change id', async (t) => {
  const m = await loop(t);
  let answer: () => void = () => {};
  m.net.on('PATCH /api/projects/p1', () => new Promise<Response>((done) => {
    answer = () => { m.state.stored = 'maintained'; done(new Response('{}', { status: 200, headers: { 'x-change-id': 'c7' } })); };
  }) as unknown as Response);
  m.net.on('POST /api/undo/c7', () => { m.state.stored = 'development'; return { ok: true }; });
  await choose(radio(m, 'maintained'));
  assert.deepEqual(checked(m), ['maintained']);
  await act(async () => answer());
  await m.settle();
  assert.equal(patches(m).length, 1);
  assert.deepEqual(patches(m)[0].body, { stage: 'maintained' });
  assert.deepEqual(checked(m), ['maintained']);
  assert.ok(m.view().includes('Changed how careful the loop is.'));
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c7'));
  // The lists read again 60 ms after a change, longer than settle waits for.
  await act(() => new Promise<void>((done) => setTimeout(done, 120)));
  await m.settle();
  assert.deepEqual(checked(m), ['development']);
});

test('an answer without a change id says "Nothing was changed." and offers no Undo', async (t) => {
  const m = await loop(t);
  m.net.on('PATCH /api/projects/p1', () => ({}));
  await choose(radio(m, 'prototype'));
  await m.settle();
  assert.ok(m.view().includes('Nothing was changed.'));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});

test('a refusal shows the server\'s words, offers no Undo, and the stored stage is chosen again', async (t) => {
  const m = await loop(t);
  const why = 'This project is no longer here.';
  m.net.on('PATCH /api/projects/p1', () => json(404, { error: why }));
  await choose(radio(m, 'maintained'));
  await m.settle();
  assert.ok(m.view().includes(why));
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  assert.deepEqual(checked(m), ['development']);
  assert.deepEqual(headings(m), ['Prototype', 'In developmentSelected', 'Maintained']);
});

test('under 760 px only the chosen column is in the table', async (t) => {
  const m = await loop(t, { width: 500, stored: 'prototype' });
  assert.deepEqual(headings(m), ['PrototypeSelected']);
  assert.ok(rows(m).every((r) => r.length === 2));
  await resize(1200);
  assert.equal(headings(m).length, 3);
});

test('a failed read offers Try again and reads again', async (t) => {
  let fail = true;
  const why = 'The projects could not be read.';
  const m = await loop(t, { answer: () => (fail ? json(500, { error: why }) : listed('development')) });
  const alert = find(m.box, (n) => n.attributes.role === 'alert' && n.textContent.includes(why))!;
  assert.equal(section(m), undefined);
  fail = false;
  await press(byText(alert, 'button', 'Try again'));
  await m.settle();
  assert.deepEqual(checked(m), ['development']);
  assert.equal(m.view().includes(why), false);
});

test('a project missing from the list draws nothing', async (t) => {
  const m = await loop(t, { answer: () => listed('development', 'other') });
  assert.equal(section(m), undefined);
  assert.equal(m.view().includes('How careful'), false);
});

test('nothing in the section speaks of Deploy', async (t) => {
  const m = await loop(t);
  assert.equal(/deploy/i.test(section(m).textContent), false);
});
