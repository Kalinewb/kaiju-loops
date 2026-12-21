// The Ask box on Now: nothing is asked until the button is pressed, the answer in Simple and Advanced, "and N more",
// pages in E-ink, Close, and a failed read that leaves the board and the questions alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, eventSources, filled, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { AskAnswer, AskGroup } from '../shared/ask.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const ASK = () => `GET /api/ask?q=waiting&since=${midnight()}`;
const w = (tech: string, plain: string) => ({ tech, plain });
const BUTTON = 'Why is it waiting?';

const board = (projects = 1): NowAnswer => ({
  projects, since: midnight(),
  cards: projects ? [{ id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status: w('waiting to start', 'Waiting for its turn.') }] : [],
  red: [], moves: [],
  figures: { atWork: 0, engineers: 2, idle: w('none', 'None.'), tests: { count: 0, cause: w('-', '-') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 0 },
});
const titles = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ id: `N-${from + i}`, title: `Task number ${from + i}`, projectName: 'Notch', at: 1 + i }));
const group = (text: [string, string], tasks: number, o: Partial<AskGroup> = {}): AskGroup => ({
  text: w(...text), projectName: 'Notch', count: tasks, taskCount: tasks, tasks: titles(Math.min(tasks, 20)), ...o,
});
const answer = (groups: AskGroup[]): AskAnswer => ({
  q: 'waiting', lead: w(`${groups.reduce((n, g) => n + g.count, 0)} tasks waiting`, `${groups.reduce((n, g) => n + g.count, 0)} tasks are waiting.`), groups,
});
const STOPPED = group(['stopped by the owner', 'Stopped by you. Start it when you want it to go on.'], 8);
const TURN = group(['waiting to start', 'Waiting for its turn.'], 1, { projectName: 'Mill', tasks: [{ id: 'M-1', title: 'Mill job', projectName: 'Mill', at: 1 }] });

/** Draws Now once the fake server knows its answers. */
async function now(t: TestContext, ask: () => Response | object, o: { mode?: Mode; saved?: Record<string, string>; projects?: number } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(NowScreen) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }), { saved: o.saved });
  m.net.on(`GET /api/now?since=${midnight()}`, () => board(o.projects ?? 1));
  m.net.on(ASK(), ask);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  const asks = () => m.net.sent.filter((s) => s.path.startsWith('/api/ask')).length;
  const section = () => find(m.box, (n) => n.attributes['data-pick'] === 'the Ask box') as Node_ | undefined;
  const panel = () => section() && find(section()!, (n) => n.attributes.role === 'status');
  const button = (label: string) => byText(m.box, 'button', label);
  return { ...m, asks, section, panel, button };
}

test('nothing is asked until the button is pressed; the box is a heading, a labelled input, a plain Send and the three questions', async (t) => {
  const m = await now(t, () => answer([STOPPED]));
  assert.equal(m.asks(), 0);
  assert.ok(m.section(), 'the Ask box is drawn when a project exists');
  assert.match(m.section()!.textContent, /^Ask/);
  assert.ok(m.button(BUTTON));
  assert.equal((m.box.all() as Node_[]).filter((n) => n.nodeName === 'H2' && n.textContent === 'Ask').length, 1, 'one Ask section');
  const inputs = (m.section()!.all() as Node_[]).filter((n) => n.nodeName === 'INPUT' || n.nodeName === 'TEXTAREA');
  assert.equal(inputs.length, 1, 'one input');
  const label = find(m.section()!, (n) => n.nodeName === 'LABEL')!;
  assert.equal(label.textContent, 'Ask, or add an idea…');
  assert.equal(props(label).htmlFor, props(inputs[0]).id, 'the label names the input');
  assert.deepEqual((m.section()!.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON').map((n) => n.textContent), ['Send', BUTTON, 'Merged today', 'Failed today'], 'Send and the three questions, all in the one section');
  assert.equal(filled(m.section()!).length, 0, 'no filled button');
  assert.equal(m.panel(), undefined);
});

test('it sits under the questions in the left column', async (t) => {
  const m = await now(t, () => answer([STOPPED]));
  const v = m.view();
  assert.ok(v.indexOf('Needs you') < v.indexOf('Ask'), 'Ask comes after Needs you');
  assert.ok(v.indexOf('Ask') < v.indexOf('Ready 1'), 'and before the board');
});

test('pressing it opens the answer in a plain panel: the lead, then each reason with its count, project and titles', async (t) => {
  const m = await now(t, () => answer([STOPPED, TURN]));
  await press(m.button(BUTTON)); await m.settle();
  assert.equal(m.asks(), 1);
  assert.equal(m.net.sent.find((s) => s.path.startsWith('/api/ask'))!.path, `/api/ask?q=waiting&since=${midnight()}`);
  const p = m.panel();
  assert.ok(p, 'a panel with role=status');
  const v = p!.textContent;
  assert.match(v, /^9 tasks are waiting\./);
  assert.match(v, /8 tasks: Stopped by you\. Start it when you want it to go on\./);
  assert.match(v, /1 task: Waiting for its turn\./);
  assert.match(v, /Notch/); assert.match(v, /Mill/);
  assert.match(v, /Mill job/);
  assert.equal(m.button(BUTTON)!.attributes['aria-expanded'], 'true');
  assert.equal(filled(m.section()!).length, 0);
});

test('Simple shows no ids and the plain wording', async (t) => {
  const m = await now(t, () => answer([STOPPED, TURN]));
  await press(m.button(BUTTON)); await m.settle();
  const v = m.panel()!.textContent;
  assert.doesNotMatch(v, /\bN-\d+\b|\bM-1\b/, 'no ids');
  assert.ok(!v.includes('stopped by the owner') && !v.includes('9 tasks waiting'), 'no technical wording');
  assert.match(v, /Task number 1/);
});

test('Advanced shows the ids and the technical wording', async (t) => {
  const m = await now(t, () => answer([STOPPED, TURN]), { mode: 'advanced' });
  await press(m.button(BUTTON)); await m.settle();
  const v = m.panel()!.textContent;
  assert.match(v, /9 tasks waiting/);
  assert.match(v, /stopped by the owner/);
  assert.match(v, /N-1 · Task number 1/);
  assert.match(v, /M-1 · Mill job/);
  assert.ok(!v.includes('Stopped by you.'), 'the plain wording is for Simple');
});

test('five titles and "and N more", counted from the whole group, also when the answer lists only 20', async (t) => {
  const big = group(['waiting to start', 'Waiting for its turn.'], 30, { taskCount: 30, tasks: titles(20) });
  const m = await now(t, () => answer([STOPPED, big]));
  await press(m.button(BUTTON)); await m.settle();
  const v = m.panel()!.textContent;
  assert.match(v, /8 tasks:/);
  assert.match(v, /Task number 5(?!\d)/);
  assert.ok(!v.includes('Task number 6'), 'only five are listed');
  assert.match(v, /and 3 more/);
  assert.match(v, /30 tasks: Waiting for its turn\./);
  assert.match(v, /and 25 more/);
});

test('in E-ink the titles page through Next page, and what the answer does not list is still counted', async (t) => {
  const big = group(['waiting to start', 'Waiting for its turn.'], 23, { taskCount: 23, tasks: titles(20) });
  const m = await now(t, () => answer([big]), { saved: { 'vibmngr-appearance': 'eink' } });
  await press(m.button(BUTTON)); await m.settle();
  let v = m.panel()!.textContent;
  assert.match(v, /Task number 5(?!\d)/); assert.ok(!v.includes('Task number 6'));
  assert.match(v, /Page 1 of 4/);
  assert.match(v, /and 3 more/);
  await press(m.button('Next page'));
  v = m.panel()!.textContent;
  assert.match(v, /Task number 6(?!\d)/); assert.ok(!v.includes('Task number 5 ') && !/Task number 5(?!\d)/.test(v));
  assert.match(v, /Page 2 of 4/);
  assert.ok(m.button('Next page'), 'the paging buttons are real buttons');
});

test('Close removes the answer and gives the keyboard back to the button that opened it', async (t) => {
  const m = await now(t, () => answer([STOPPED]));
  const opener = m.button(BUTTON)!;
  await press(opener); await m.settle();
  assert.ok(m.panel());
  await press(m.button('Close'));
  assert.equal(m.panel(), undefined);
  assert.equal(m.button('Close'), undefined);
  assert.ok((globalThis as any).document.activeElement === opener, 'the focus is back on the button');
  assert.equal(m.button(BUTTON)!.attributes['aria-expanded'], 'false');
  // It can be asked again.
  await press(m.button(BUTTON)); await m.settle();
  assert.ok(m.panel());
});

test('while open the answer is read again when tasks change, and not when it is closed', async (t) => {
  let n = 8;
  const m = await now(t, () => answer([group(['waiting to start', 'Waiting for its turn.'], n)]));
  openStream();
  const send = async (topic: string) => { await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic }) }); }); await m.settle(); };
  await send('tasks');
  assert.equal(m.asks(), 0, 'closed: nothing is read');
  await press(m.button(BUTTON)); await m.settle();
  assert.match(m.panel()!.textContent, /^8 tasks are waiting\./);
  n = 7; await send('tasks');
  assert.match(m.panel()!.textContent, /^7 tasks are waiting\./);
  n = 6; await send('loops');
  assert.match(m.panel()!.textContent, /^6 tasks are waiting\./);
  await press(m.button('Close'));
  const before = m.asks();
  n = 5; await send('tasks');
  assert.equal(m.asks(), before, 'closed again: nothing is read');
});

test('nothing waiting still answers, with the reason nobody is at work', async (t) => {
  const m = await now(t, () => ({ q: 'waiting', lead: w('nothing waiting · no loop running', 'Nothing is waiting. No loop is running. Start one to get work going.'), groups: [] }));
  await press(m.button(BUTTON)); await m.settle();
  assert.equal(m.panel()!.textContent, 'Nothing is waiting. No loop is running. Start one to get work going.');
});

test('a failed read says why and offers Try again, and the board and the questions stay', async (t) => {
  let fail = true;
  const m = await now(t, () => fail ? json(500, { error: 'VibMngr could not read what is waiting. Try again in a moment.' }) : answer([STOPPED]));
  await press(m.button(BUTTON)); await m.settle();
  const v = m.view();
  assert.match(v, /VibMngr could not read what is waiting\./);
  const retry = byText(m.section()!, 'button', 'Try again');
  assert.ok(retry, 'Try again is offered inside the Ask box');
  assert.equal(m.panel(), undefined, 'no answer is shown');
  assert.match(v, /Needs you/); assert.match(v, /Nothing needs you\./);
  assert.match(v, /Now playing/); assert.match(v, /Ready 1/);
  assert.doesNotMatch(v, /Loading/);
  fail = false;
  await press(retry); await m.settle();
  assert.match(m.panel()!.textContent, /^8 tasks are waiting\./);
  assert.match(m.view(), /Now playing/);
});

test('without a project there is no Ask box and nothing is asked', async (t) => {
  const m = await now(t, () => answer([STOPPED]), { projects: 0 });
  assert.equal(m.section(), undefined);
  assert.equal(m.button(BUTTON), undefined);
  assert.match(m.view(), /No project yet\./);
  assert.equal(m.asks(), 0);
});

test('every target in the box is a real button, and it asks only the real route', async (t) => {
  const m = await now(t, () => answer([STOPPED]));
  await press(m.button(BUTTON)); await m.settle();
  for (const b of (m.section()!.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON')) {
    assert.ok(props(b).className.includes('min-h-target'), `${b.textContent} is at least 44 px`);
    assert.ok(!/#[0-9a-f]{3,6}\b|rgb\(/i.test(props(b).className), 'no raw colour');
  }
  for (const s of m.net.sent.filter((x) => x.path.startsWith('/api/ask'))) assert.equal(s.method, 'GET');
});
