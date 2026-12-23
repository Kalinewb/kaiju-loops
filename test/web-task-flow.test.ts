// "How a task is handled" at /how: artboard 4's words, its lists, a phone and E-ink, and the way there from Now and back.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, eventSources, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { assertBefore } from './helpers/text-order.ts';
import { TASK_FLOW_TITLE, TASK_NOTES, TASK_STEPS, TASK_WAYS_BACK } from '../shared/task-flow.ts';
import type { NowAnswer } from '../shared/now.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');

const app = (t: TestContext, at: string, opts: Parameters<typeof mount>[2] = {}) =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: [at] }), children: createElement(App) }), opts);
const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const main = (box: Node_) => find(box, (n) => n.nodeName === 'MAIN')!;
const heading = (box: Node_) => find(box, (n) => n.nodeName === 'H1')?.textContent;

test('the words are the design\'s words', () => {
  assert.equal(TASK_FLOW_TITLE, 'How a task is handled');
  assert.deepEqual(TASK_STEPS.map((s) => `${s.name}: ${s.line}`), [
    "Intake: an idea, a bug the tester found, an auditor's finding, a failing test",
    'Triage (Product manager): duplicate? size, kind, risk, checks; too big is split',
    'Queue: repair first, then Critical, then the order of the goals',
    'Build (Engineer): one task, fresh start, checks its own work before handing over',
    'Tests: what the stage asks for',
    'Review (Reviewer): blocking findings go back',
    'Merge: automatic unless the risk rules say it is yours',
    'Deploy and watch: the tester uses the result',
  ]);
  assert.deepEqual(TASK_WAYS_BACK.map((w) => w.text), [
    'Failed: back to Build with what failed, up to 3 times',
    'Still failing: a stronger model, then split it, then it Needs you',
    'Unclear or risky: Needs you (a question with buttons)',
  ]);
  assert.deepEqual([...TASK_NOTES], [
    'Severity is how bad a problem is (set by who found it). Priority is the order it is done in (set by the product manager from the goals).',
    'Triage ends in one of three: now, later, never.',
  ]);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`/how shows the title, the steps in order, the ways back and the notes (${mode})`, async (t) => {
    const m = await app(t, '/how', { me: { user: { id: 'u', name: 'O' }, mode, setup: 'guided' } });
    assert.equal(heading(m.box), TASK_FLOW_TITLE);
    const page = main(m.box);
    const ordered = all(page, 'OL');
    assert.equal(ordered.length, 1);
    assert.deepEqual(all(ordered[0], 'LI').map((li) => li.textContent), TASK_STEPS.map((s) => s.name + s.line));
    const ways = all(page, 'UL');
    assert.equal(ways.length, 1);
    assert.deepEqual(all(ways[0], 'LI').map((li) => li.textContent), TASK_WAYS_BACK.map((w) => `${w.text}Returns to ${w.to}`));
    assertBefore(page.textContent, TASK_STEPS[7].line, TASK_WAYS_BACK[0].text);
    assertBefore(page.textContent, TASK_WAYS_BACK[2].text, TASK_NOTES[0]);
    assertBefore(page.textContent, TASK_NOTES[0], TASK_NOTES[1]);
  });
}

for (const [name, opts] of [['on a phone', { width: 390 }], ['in E-ink', { saved: { 'vibmngr-appearance': 'eink' } }]] as const) {
  test(`/how draws ${name}`, async (t) => {
    const m = await app(t, '/how', opts);
    assert.equal(heading(m.box), TASK_FLOW_TITLE);
    assert.equal(all(main(m.box), 'LI').length, TASK_STEPS.length + TASK_WAYS_BACK.length);
    if ('saved' in opts) assert.equal(eventSources.length, 0);
  });
}

test('Now links to the page, and Back to Now leads back', async (t) => {
  const none = { tech: 'none', plain: 'None.' };
  const seeded: NowAnswer = { projects: 1, since: 0, cards: [], red: [], moves: [], figures: { atWork: 0, engineers: 1, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 } };
  const since = new Date().setHours(0, 0, 0, 0);
  const m = await app(t, '/plan');
  m.net.on(`GET /api/now?since=${since}`, () => seeded);
  await press(byText(find(m.box, (n) => n.attributes['data-nav'] === 'top')!, 'a', 'Now'));
  await m.settle();
  const link = byText(main(m.box), 'a', TASK_FLOW_TITLE)!;
  assert.equal(link.attributes.href, '/how');
  assert.match(link.attributes.class, /\bmin-h-target\b/);
  await press(link);
  await m.settle();
  assert.equal(heading(m.box), TASK_FLOW_TITLE);
  const back = byText(main(m.box), 'a', 'Back to Now')!;
  assert.match(back.attributes.class, /\bmin-h-target\b/);
  await press(back);
  await m.settle();
  assert.equal(heading(m.box), 'Now');
});
