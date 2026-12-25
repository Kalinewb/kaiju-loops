// A project's page lists its loops, pauses each on its own and adds one in four choices; the Loops tab counts the others.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { loop, button, posts } from './helpers/web-loop.ts';
import type { M } from './helpers/web-loop.ts';
import { choose, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');

const URL = '/api/projects/p1/loops';
const why = { code: 'loop_stopped_owner', tech: 'stopped · by the owner', plain: 'Stopped by you.' };
const entry = (id: string, name: string, o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id, project_id: 'p1', name, job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: why, ...o,
});
const BUILD = entry('p1', 'Build', { state: 'running' });
const CARE = entry('loop-abc-1', 'Look after', { job: 'maintain' });
const LOOK = entry('loop-abc-2', 'Look around', { job: 'check', wakes: 'daily', state: 'running' });

async function page(t: TestContext, list: ProjectLoopEntry[], setup: 'ready' | 'setting_up' = 'ready') {
  const m = await loop(t);
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: setup, state: 'stopped', reason: why }] }));
  m.net.on(`GET ${URL}`, () => ({ loops: list }));
  // The first read happened before the answers were set.
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
  return m;
}
const changed = (body: object, id: string) => () => new Response(JSON.stringify(body), { status: 200, headers: { 'x-change-id': id } });
const row = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'LI' && (n.all() as Node_[]).some((x) => x.nodeName === 'H3' && x.textContent === name))!;
const form = (m: M) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add a loop');
const radio = (m: M, value: string) => find(form(m)!, (n) => n.nodeName === 'INPUT' && props(n).value === value)!;
/** The state label beside a row's name. */
const chip = (m: M, name: string) => (find(row(m, name), (n) => n.nodeName === 'H3')!.parentNode!.childNodes[1] as Node_).textContent;
const boxes = (m: M) => (form(m)!.all() as Node_[]).filter((n) => n.nodeName === 'INPUT' && props(n).type === 'checkbox');
const ALL_PAUSED = 'All loops are paused. New ideas are still turned into tasks, which uses a little.';

test('one row per loop with what it does, when it wakes, its reason and one named button', async (t) => {
  const m = await page(t, [BUILD, CARE, LOOK]);
  const view = m.view();
  for (const s of ['Builds what is planned · all the time', 'Fixes bugs and keeps things up to date · all the time', 'Looks around and reports · daily', 'Stopped by you.', 'The three pages below are for the Build loop.']) assert.ok(view.includes(s), s);
  assert.ok(view.indexOf('Fixes bugs') < view.indexOf('Who gets what'), 'the loops come first');
  assert.ok(button(m, 'Pause: Build'));
  assert.equal(button(m, 'Start: Build'), undefined);
  assert.ok(button(m, 'Start: Look after'));
  assert.equal(button(m, 'Remove: Build'), undefined);
  assert.equal(button(m, 'Remove: Look around'), undefined, 'a running loop cannot be removed');
  assert.ok(button(m, 'Remove: Look after'));
  assert.equal(view.includes('loop-abc'), false);
});

test('each row says its state: running, paused, stopping, or not started before the setup is finished', async (t) => {
  const m = await page(t, [BUILD, CARE, entry('loop-abc-3', 'Look back', { state: 'stopping' })]);
  assert.equal(chip(m, 'Build'), 'Running');
  assert.equal(chip(m, 'Look after'), 'Paused');
  assert.equal(chip(m, 'Look back'), 'Stopping');
  const unfinished = await page(t, [entry('p1', 'Build', { state: 'setting_up' })], 'setting_up');
  assert.equal(chip(unfinished, 'Build'), 'Not started');
});

test('a paused Build loop has no Remove', async (t) => {
  const m = await page(t, [entry('p1', 'Build')]);
  assert.equal(button(m, 'Remove: Build'), undefined);
});

test('Pause acts at once with Undo, a double press sends one request, and other rows are not touched', async (t) => {
  const m = await page(t, [BUILD, LOOK]);
  const before = row(m, 'Look around').textContent;
  m.net.on('POST /api/project-loops/p1/stop', changed(entry('p1', 'Build'), 'c1'));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  const pause = button(m, 'Pause: Build');
  await act(async () => { props(pause).onClick(); props(pause).onClick(); });
  await m.settle();
  assert.deepEqual(posts(m).map((s) => s.path), ['/api/project-loops/p1/stop']);
  assert.match(m.view(), /Build is paused\./);
  assert.equal(row(m, 'Look around').textContent, before);
  assert.equal(dialogs(m.box).length, 0);
  await press(button(m, 'Undo')); await m.settle();
  assert.equal(posts(m).at(-1)!.path, '/api/undo/c1');
});

test('Start and Remove use the loop\'s own address and offer Undo', async (t) => {
  const m = await page(t, [BUILD, CARE]);
  m.net.on('POST /api/project-loops/loop-abc-1/start', changed({ ...CARE, state: 'running' }, 'c2'));
  m.net.on('DELETE /api/project-loops/loop-abc-1', changed({ ok: true }, 'c3'));
  await press(button(m, 'Start: Look after')); await m.settle();
  assert.match(m.view(), /Look after is running\./);
  await press(button(m, 'Remove: Look after')); await m.settle();
  assert.deepEqual(posts(m).map((s) => `${s.method} ${s.path}`), ['POST /api/project-loops/loop-abc-1/start', 'DELETE /api/project-loops/loop-abc-1']);
  assert.match(m.view(), /Removed Look after\./);
  assert.ok(button(m, 'Undo'));
  assert.equal(dialogs(m.box).length, 0);
});

test('the all-paused line shows only when every loop is paused and the setup is finished', async (t) => {
  assert.ok((await page(t, [entry('p1', 'Build'), CARE])).view().includes(ALL_PAUSED));
  assert.equal((await page(t, [BUILD, CARE])).view().includes(ALL_PAUSED), false);
  const unfinished = await page(t, [entry('p1', 'Build', { state: 'setting_up' })], 'setting_up');
  assert.equal(unfinished.view().includes(ALL_PAUSED), false);
  assert.equal(button(unfinished, 'Start: Build'), undefined);
});

test('adding a checking loop asks four questions in order, sends it once and says it is paused', async (t) => {
  const m = await page(t, [BUILD, LOOK]);
  await press(button(m, 'Add a loop'));
  assert.match(form(m)!.textContent, /What should it do\?/);
  assert.equal(form(m)!.textContent.includes('Who is in it?'), false);
  await choose(radio(m, 'check'));
  await press(button(m, 'Next'));
  assert.match(form(m)!.textContent, /When does it wake\?/);
  await press(button(m, 'Next'));
  assert.match(form(m)!.textContent, /Who is in it\?/);
  assert.equal(form(m)!.textContent.includes('Engineer'), false, 'engineers never wake in a checking loop');
  assert.equal(boxes(m).filter((n) => props(n).checked).length, 1);
  await press(button(m, 'Next'));
  assert.match(form(m)!.textContent, /How much may it use\?/);
  assert.equal(form(m)!.textContent.includes('Engineers at most'), false);
  m.net.on(`POST ${URL}`, changed(entry('n', 'Look around 2', { job: 'check' }), 'c4'));
  const add = button(m, 'Add');
  await act(async () => { const e = { preventDefault() {} }; props(add).onClick(e); props(add).onClick(e); });
  await m.settle();
  assert.deepEqual(posts(m).map((s) => s.body), [{ name: 'Look around 2', job: 'check', wakes: 'daily', goal: 'steady', week_share: 50, people: [{ template: 'qa-tester', count: 1 }] }]);
  assert.match(m.view(), /Added Look around 2\. It is paused\. Press Start/);
  assert.equal(form(m), undefined);
  assert.ok(button(m, 'Undo'));
  assert.equal(dialogs(m.box).length, 0);
});

test('a healthy-app loop skips the waking question, and a refusal keeps the form and what was typed', async (t) => {
  const m = await page(t, [BUILD]);
  await press(button(m, 'Add a loop'));
  await press(button(m, 'Next'));
  assert.match(form(m)!.textContent, /Who is in it\?/);
  await press(button(m, 'Next'));
  const number = () => find(form(m)!, (n) => n.nodeName === 'INPUT' && props(n).type === 'number')!;
  await act(async () => { props(number()).onChange({ target: { value: '3' } }); });
  m.net.on(`POST ${URL}`, () => json(400, { error: 'A project has only so many loops. Nothing was changed.' }));
  await press(button(m, 'Add')); await m.settle();
  assert.match(m.view(), /Nothing was changed\./);
  assert.ok(form(m));
  assert.equal(props(number()).value, '3');
  assert.deepEqual(posts(m)[0].body, { name: 'Look after', job: 'maintain', goal: 'steady', week_share: 50, engineers_max: 3, people: [{ template: 'engineer', count: 3 }] });
});

test('a loop needs at least one person', async (t) => {
  const m = await page(t, [BUILD]);
  await press(button(m, 'Add a loop'));
  await press(button(m, 'Next'));
  await act(async () => { props(boxes(m).find((n) => props(n).checked)!).onChange(); });
  await press(button(m, 'Next'));
  assert.match(m.view(), /Choose at least one person\./);
  assert.match(form(m)!.textContent, /Who is in it\?/);
});

test('a failed read says so and can be read again', async (t) => {
  const m = await page(t, [BUILD]);
  m.net.on(`GET ${URL}`, () => json(500, { error: 'It broke.' }));
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale()); await m.settle();
  assert.match(m.view(), /The loops cannot be read\./);
  m.net.on(`GET ${URL}`, () => ({ loops: [BUILD, CARE] }));
  await press(button(m, 'Read the loops again')); await m.settle();
  assert.ok(button(m, 'Start: Look after'));
  assert.equal(m.view().includes('The loops cannot be read.'), false);
});

async function tab(t: TestContext, list: ProjectLoopEntry[], cards = 1) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router })));
  const card = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason: why };
  m.net.on('GET /api/loops', () => ({ loops: cards ? [card] : [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on(`GET ${URL}`, () => ({ loops: list }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  return m;
}

test('the Loops tab keeps one card and counts the other loops', async (t) => {
  assert.ok((await tab(t, [BUILD, CARE, LOOK])).view().includes('2 more loops: 1 running, 1 paused'));
  assert.ok((await tab(t, [BUILD, CARE])).view().includes('1 more loop: 1 paused'));
  assert.equal((await tab(t, [BUILD])).view().includes('more loop'), false);
});

test('the Loops tab with no projects says each project starts with one loop', async (t) => {
  const view = (await tab(t, [], 0)).view();
  assert.ok(view.includes('A loop is a team working on one project. Each project starts with one, and you can add more.'), view);
});
