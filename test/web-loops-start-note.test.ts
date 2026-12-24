// The Loops page and a project's page say that the idea, or the last answers, were never sent, beside their Start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { loop } from './helpers/web-loop.ts';
import { byText, createElement, dialogs, filled, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { LoopEntry, ProjectLoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');

const NOT_ASKED = { code: 'start_talk_not_asked', tech: 'the round is not handed out', plain: 'Your idea was not asked.' };
const NOT_SENT = { code: 'start_talk_answers_not_sent', tech: 'the answers are not handed out', plain: 'Your last answers were not sent on.' };
const why = { code: 'loop_stopped_ready', tech: 'stopped · setup complete', plain: 'Stopped: ready to start.' };
const card = (id: string, name: string, o: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: id, name, stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: 'Laptop', reason: why, ...o,
});

async function loopsPage(t: TestContext, list: () => LoopEntry[], mode: 'simple' | 'advanced' = 'simple') {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router })), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: list() }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [{ value: 'm1', label: 'Laptop' }] } }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  return m;
}

const nodes = (box: Node_) => box.all() as Node_[];
const section = (box: Node_, name: string) => nodes(box).find((n) => n.nodeName === 'SECTION' && nodes(n).some((x) => x.nodeName === 'H2' && x.textContent === name))!;
const paragraph = (box: Node_, text: string) => nodes(box).find((n) => n.nodeName === 'P' && n.textContent.includes(text));
const starts = (box: Node_) => nodes(box).find((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Start')!;
const before = (box: Node_, a: Node_, b: Node_) => nodes(box).indexOf(a) < nodes(box).indexOf(b);

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a card shows its note above Start, described by the card's heading`, async (t) => {
    const m = await loopsPage(t, () => [card('p1', 'Notch', { start_note: NOT_ASKED })], mode);
    const [said, other] = mode === 'simple' ? [NOT_ASKED.plain, NOT_ASKED.tech] : [NOT_ASKED.tech, NOT_ASKED.plain];
    const line = paragraph(m.box, said)!;
    assert.ok(line);
    assert.equal(line.textContent.includes(other), false);
    assert.ok(before(m.box, line, starts(m.box)));
    assert.equal(nodes(line).find((n) => n.nodeName === 'BUTTON')!.attributes['aria-describedby'], 'loop-p1');
    assert.equal(filled(m.box).length, 1);
    assert.equal(dialogs(m.box).length, 0);
  });
}

test('each of two cards shows only its own note', async (t) => {
  const m = await loopsPage(t, () => [card('p1', 'First', { start_note: NOT_ASKED }), card('p2', 'Second', { start_note: NOT_SENT })]);
  for (const [name, own, others] of [['First', NOT_ASKED, NOT_SENT], ['Second', NOT_SENT, NOT_ASKED]] as const) {
    assert.ok(paragraph(section(m.box, name), own.plain), name);
    assert.equal(paragraph(section(m.box, name), others.plain), undefined, name);
  }
  assert.equal(filled(m.box).length, 1);
  assert.equal(dialogs(m.box).length, 0);
});

test('a card without a note shows none', async (t) => {
  const m = await loopsPage(t, () => [card('p1', 'Notch')]);
  assert.equal(m.view().includes(NOT_ASKED.plain), false);
  assert.equal(m.view().includes(NOT_SENT.plain), false);
});

test('a card without a machine shows its note too', async (t) => {
  const m = await loopsPage(t, () => [card('p1', 'Notch', { machine: null, start_note: NOT_ASKED })]);
  assert.ok(paragraph(m.box, NOT_ASKED.plain));
});

test('the note is gone once Start was pressed and the list was read again without it', async (t) => {
  let entry = card('p1', 'Notch', { start_note: NOT_ASKED });
  const m = await loopsPage(t, () => [entry]);
  m.net.on('POST /api/loops/p1/start', () => {
    entry = card('p1', 'Notch', { state: 'running' });
    return new Response(JSON.stringify(entry), { status: 200, headers: { 'x-change-id': 'c1' } });
  });
  assert.ok(paragraph(m.box, NOT_ASKED.plain));
  await press(byText(m.box, 'button', 'Start')); await m.settle();
  assert.equal(paragraph(m.box, NOT_ASKED.plain), undefined);
});

const row = (id: string, name: string, job: ProjectLoopEntry['job']): ProjectLoopEntry => ({
  id, project_id: 'p1', name, job, wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: why,
});

test("on the project's page the note stands above Start in the Build loop's row only, once the list is answered", async (t) => {
  const m = await loop(t);
  let answer: (r: Response) => void = () => {};
  const later = new Promise<Response>((done) => { answer = done; });
  m.net.on('GET /api/loops', () => later);
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [row('p1', 'Build', 'build'), row('loop-abc-1', 'Look after', 'maintain')] }));
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  // Not m.settle(): it waits for every request, and /api/loops is held back here.
  for (let i = 0; i < 100 && !m.view().includes('Look after'); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  const li = (name: string) => nodes(m.box).find((n) => n.nodeName === 'LI' && nodes(n).some((x) => x.nodeName === 'H3' && x.textContent === name))!;
  assert.ok(li('Build'));
  assert.equal(m.view().includes(NOT_ASKED.plain), false);
  await act(async () => { answer(json(200, { loops: [card('p1', 'Notch', { start_note: NOT_ASKED })] })); });
  await m.settle();
  const line = paragraph(li('Build'), NOT_ASKED.plain)!;
  assert.ok(line);
  const start = nodes(li('Build')).find((n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Start: Build')!;
  assert.ok(before(li('Build'), line, start));
  assert.equal(paragraph(li('Look after'), NOT_ASKED.plain), undefined);
});
