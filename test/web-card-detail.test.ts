// A card's detail panel: the five-step strip, what each mode shows, what every control reports, and what only some cards have.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { taskSteps } from '../shared/task-detail.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';
import type { Stage } from '../shared/flow.ts';

const { Detail } = await import('../web/src/screens/now/Detail.tsx');

const task = (more: Partial<TaskDetail> = {}): TaskDetail => ({
  id: 'N-153', stage: 'tests', priority: 'critical', title: 'Make the hosting tests pass', projectName: 'Notch',
  status: { tech: 'checks queued', plain: 'Waiting for the tests for 9 minutes' },
  problem: { tech: './dev/hosting.sh (exit 1)', plain: 'The tests did not pass' },
  attempts: [
    { n: 1, text: { tech: 'Attempt 1 · exit 1 after 25 s', plain: 'Attempt 1 · built · tests failed' } },
    { n: 2, text: { tech: 'Attempt 2 · checks queued', plain: 'Attempt 2 · waiting for the tests' } },
  ],
  assignees: [
    { value: 'auto', label: { tech: 'Automatic (the lead decides)', plain: 'Automatic (the lead decides)' } },
    { value: 'strong', label: { tech: 'Engineer · Opus', plain: 'Engineer, stronger' } },
    { value: 'owner', label: { tech: 'Me: the loop leaves it alone', plain: 'Me: the loop leaves it alone' } },
  ],
  assigned: 'strong',
  reason: { tech: 'escalated sonnet to opus after 2 failures', plain: 'It failed twice, so the lead gave it a stronger engineer.' },
  ...more,
});

async function detail(t: TestContext, value: TaskDetail, opts: { mode?: Mode; saved?: Record<string, string> } = {}) {
  const calls: unknown[][] = [];
  const log = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
  const m = await mount(t, () => createElement(Detail, {
    task: value, onClose: log('close'), onAssign: log('assign'), onHint: log('hint'), onTop: log('top'),
    onStop: log('stop'), onLog: log('log'), onFeedback: log('feedback'),
  }), { me: null, saved: opts.saved });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }));
  return { ...m, calls };
}
const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
const one = (box: Node_, tag: string) => all(box, tag)[0];
const button = (box: Node_, label: string) => byText(box, 'button', label);
const current = (box: Node_) => all(box, 'LI').filter((n) => n.attributes['aria-current'] === 'step').map((n) => n.textContent);
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const submit = (n: Node_) => act(async () => { props(n).onSubmit({ preventDefault() {} }); });

const STRIP: Record<Stage, string> = {
  triage: 'todo todo todo todo todo', ready: 'current todo todo todo todo', building: 'done current todo todo todo',
  tests: 'done done current todo todo', review: 'done done done current todo', merging: 'done done done current todo',
  merged: 'done done done done current', held: 'todo todo todo todo todo', dropped: 'todo todo todo todo todo',
};

test('the strip: five steps in order, marked for every stage, with merging under Review', () => {
  for (const [stage, states] of Object.entries(STRIP)) {
    const steps = taskSteps(stage as Stage);
    assert.deepEqual(steps.map((s) => s.name), ['Ready', 'Building', 'Tests', 'Review', 'Merged']);
    assert.equal(steps.map((s) => s.state).join(' '), states, stage);
  }
});

test('the drawn strip marks the current step with aria-current and a word', async (t) => {
  const m = await detail(t, task());
  assert.deepEqual(current(m.box), ['TestsNow']);
  assert.deepEqual(all(m.box, 'LI').slice(0, 5).map((n) => n.textContent), ['ReadyDone', 'BuildingDone', 'TestsNow', 'Review', 'Merged']);
});

test('Simple: title, project, status, problem, attempts and reason in plain words, with no id, command or model', async (t) => {
  const m = await detail(t, task());
  assert.equal(dialogs(m.box).length, 1);
  assert.equal(dialogs(m.box)[0].attributes['aria-label'], 'Make the hosting tests pass');
  for (const shown of ['Notch · Critical priority', 'Waiting for the tests for 9 minutes', 'ProblemThe tests did not pass', 'Attempt 1 · built · tests failed', 'Attempt 2 · waiting for the tests', 'Assigned to', 'Engineer, stronger', 'the lead gave it a stronger engineer.']) {
    assert.ok(m.view().includes(shown), shown);
  }
  for (const hidden of ['N-153', 'checks queued', 'hosting.sh', 'exit 1', 'Opus', 'sonnet']) assert.equal(m.view().includes(hidden), false, hidden);
  await press(button(m.box, 'Show technical detail'));
  assert.match(m.view(), /checks queued/);
});

test('Advanced: the id and the technical wording', async (t) => {
  const m = await detail(t, task(), { mode: 'advanced' });
  for (const shown of ['N-153 · Notch', 'checks queued', './dev/hosting.sh (exit 1)', 'exit 1 after 25 s', 'Engineer · Opus', 'escalated sonnet to opus']) {
    assert.ok(m.view().includes(shown), shown);
  }
  assert.equal(m.view().includes('Waiting for the tests for 9 minutes'), false);
});

test('no attempts block when nobody has tried, and no problem when there is none', async (t) => {
  const m = await detail(t, task({ attempts: [], problem: undefined }));
  assert.equal(m.view().includes('Attempt'), false);
  assert.equal(m.view().includes('Problem'), false);
});

test('each button reports once without asking, and choosing an assignee reports its value', async (t) => {
  const m = await detail(t, task());
  for (const label of ['Move to top', 'Stop', 'Open the log', 'Close']) await press(button(m.box, label));
  const select = one(m.box, 'SELECT');
  await type(select, 'owner');
  assert.deepEqual(m.calls, [['top'], ['stop'], ['log'], ['close'], ['assign', 'owner']]);
  assert.equal(dialogs(m.box).length, 1);
});

test('Give a hint opens one input and sends its trimmed text, never an empty one', async (t) => {
  const m = await detail(t, task());
  assert.equal(all(m.box, 'INPUT').length, 0);
  await press(button(m.box, 'Give a hint'));
  assert.equal(all(m.box, 'INPUT').length, 1);
  await type(one(m.box, 'INPUT'), '   ');
  await submit(one(m.box, 'FORM'));
  assert.deepEqual(m.calls, []);
  await type(one(m.box, 'INPUT'), '  Look at the bar width  ');
  await submit(one(m.box, 'FORM'));
  assert.deepEqual(m.calls, [['hint', 'Look at the bar width']]);
  assert.equal(all(m.box, 'INPUT').length, 0);
});

test('Good and Bad are only on a merged card, and report which was pressed', async (t) => {
  for (const stage of Object.keys(STRIP) as Stage[]) {
    if (stage === 'merged') continue;
    await t.test(stage, async (s) => {
      const m = await detail(s, task({ stage }));
      assert.ok(!button(m.box, 'Good'), 'Good');
      assert.ok(!button(m.box, 'Bad'), 'Bad');
    });
  }
  const m = await detail(t, task({ stage: 'merged' }));
  assert.deepEqual(current(m.box), ['MergedDone']);
  await press(button(m.box, 'Good'));
  await press(button(m.box, 'Bad'));
  assert.deepEqual(m.calls, [['feedback', 'good'], ['feedback', 'bad']]);
});

test('every button is at least 44 px and there is a labelled select', async (t) => {
  const m = await detail(t, task({ stage: 'merged' }));
  for (const b of all(m.box, 'BUTTON')) assert.match(b.attributes.class, /\bmin-h-target\b/, b.textContent);
  const label = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === 'Assigned to')!;
  assert.equal(label.attributes.for, one(m.box, 'SELECT').attributes.id);
});

test('E-ink: many attempts are paged', async (t) => {
  const attempts = Array.from({ length: 7 }, (_, i) => ({ n: i + 1, text: { tech: `t${i + 1}`, plain: `Attempt ${i + 1}` } }));
  const m = await detail(t, task({ attempts }), { saved: { 'vibmngr-appearance': 'eink' } });
  assert.match(m.view(), /Page 1 of 2/);
  assert.equal(m.view().includes('Attempt 6'), false);
  await press(button(m.box, 'Next page'));
  assert.match(m.view(), /Attempt 6/);
});
