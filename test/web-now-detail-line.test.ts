// The line of a task's detail (docs/design/screens.md, Four appearances): the same as its card's, so that in E-ink the
// detail shows a moving, waiting or failed task as the card does. The server says which; the words say it too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { setPhase } from '../server/engine/apply.ts';
import type { PhaseName } from '../shared/flow.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { Mode } from '../shared/api.ts';

const { Detail } = await import('../web/src/screens/now/Detail.tsx');

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;

async function server(t: TestContext) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  seedProject(s.db, machine.machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  /** The line of each task on the board, as its card has it. */
  const cards = async () => {
    const r = await s.call('GET', `/api/now?since=${DAY}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return Object.fromEntries((r.json as NowAnswer).cards.map((c) => [c.id, c.line ?? 'none']));
  };
  /** The line of each of these tasks, as its detail has it. */
  const details = async (ids: string[]) => Object.fromEntries(await Promise.all(ids.map(async (id) => {
    const r = await s.call('GET', `/api/tasks/${id}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return [id, (r.json as TaskDetail).line ?? 'none'] as const;
  })));
  return { ...s, cards, details };
}
const phase = (db: DatabaseSync, id: string, name: PhaseName, cause = false) =>
  setPhase(db, { id, project_id: 'p1' }, { phase: name, ...(cause && { cause: { code: name, params: {} } }) }, NOW - 60_000);
const failedAttempt = (db: DatabaseSync, id: string) =>
  db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, fail_code, fail_tech, fail_plain) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(`${id}-a1`, id, 1, T0, T0 + 1, 'checks_failed', 'checks_failed', 'Attempt failed: npm test (exit 1)', 'The attempt did not pass.');

test('the detail of a task has the line of its card', async (t) => {
  const s = await server(t);
  ['building', 'tests', 'review', 'merging', 'ready', 'tests', 'review', 'ready', 'ready', 'merged']
    .forEach((stage, i) => addTask(s.db, `N-${i + 1}`, i + 1, { stage }));
  phase(s.db, 'N-1', 'building'); phase(s.db, 'N-2', 'tests'); phase(s.db, 'N-3', 'review'); phase(s.db, 'N-4', 'merging');
  phase(s.db, 'N-6', 'waiting_tests', true); phase(s.db, 'N-7', 'waiting_limit', true);
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-8'").run();
  failedAttempt(s.db, 'N-9');
  s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-10'").run(T0);
  failedAttempt(s.db, 'N-10');
  const expected = {
    'N-1': 'moving', 'N-2': 'moving', 'N-3': 'moving', 'N-4': 'moving',
    'N-5': 'waiting', 'N-6': 'waiting', 'N-7': 'waiting', 'N-8': 'waiting',
    'N-9': 'failed', 'N-10': 'none',
  };
  assert.deepEqual(await s.cards(), expected);
  assert.deepEqual(await s.details(Object.keys(expected)), expected);
});

test('a task that waits for its tests while its computer is away is waiting in both', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1, { stage: 'tests' });
  phase(s.db, 'N-1', 'waiting_tests', true);
  s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=?").run(T0);
  assert.deepEqual(await s.cards(), { 'N-1': 'waiting' });
  assert.deepEqual(await s.details(['N-1']), { 'N-1': 'waiting' });
});

test('a task with no card on the board has no line', async (t) => {
  const s = await server(t);
  ['triage', 'held', 'held', 'dropped'].forEach((stage, i) => addTask(s.db, `N-${i + 1}`, i + 1, { stage }));
  failedAttempt(s.db, 'N-3');
  assert.deepEqual(await s.cards(), {});
  assert.deepEqual(await s.details(['N-1', 'N-2', 'N-3', 'N-4']), { 'N-1': 'none', 'N-2': 'none', 'N-3': 'none', 'N-4': 'none' });
});

const task = (line: TaskDetail['line']): TaskDetail => ({
  id: 'N-1', stage: 'tests', priority: 'medium', title: 'Title of N-1', projectName: 'Notch',
  status: { tech: 'tests running', plain: 'The tests are running.' }, attempts: [],
  assignees: [{ value: 'auto', label: { tech: 'Automatic', plain: 'Automatic' } }], assigned: 'auto',
  reason: { tech: 'not assigned yet', plain: 'Nobody has this task yet.' }, ...(line && { line }),
});

/** The panels of one detail per line given, drawn side by side on one page. */
async function drawn(t: TestContext, lines: TaskDetail['line'][], mode: Mode, width: number) {
  const m = await mount(t, () => createElement('div', null, ...lines.map((line, i) => createElement(Detail, { key: i, task: task(line), onClose: () => {} }))), { me: null, width });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'dialog');
}
const marked = (panel: Node_) => (panel.all() as Node_[]).filter((n) => 'data-state' in n.attributes);

for (const mode of ['simple', 'advanced'] as const) {
  for (const [screen, width] of [['wide', 1200], ['narrow', 390]] as const) {
    for (const line of ['moving', 'waiting', 'failed'] as const) {
      test(`the status of a ${line} task carries its line, and keeps its words, on a ${screen} screen in ${mode} mode`, async (t) => {
        const words = task(line).status[mode === 'simple' ? 'plain' : 'tech'];
        const [withLine, without] = await drawn(t, [line, undefined], mode, width);
        assert.equal(marked(withLine!).length, 1);
        const box = marked(withLine!)[0]!;
        assert.equal(box.attributes['data-state'], line);
        assert.match(box.attributes.class ?? '', /(^| )box( |$)/);
        assert.ok(box.textContent.includes(words), box.textContent);
        assert.equal(marked(without!).length, 0);
        assert.equal(without!.textContent, withLine!.textContent);
      });
    }
  }
}
