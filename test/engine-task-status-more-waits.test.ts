// A task in the pace, machine, reader, retry or product-manager wait, or held with a recorded cause, says the same words on Now's card and in the task's detail, and says the cause as recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { PhaseName } from '../shared/flow.ts';
import { words } from '../shared/words.ts';
import { setPhase, getTask } from '../server/engine/apply.ts';
import { T0, addTask, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;

const CASES: { name: string; phase: PhaseName; code: string; stage: string; params: Record<string, unknown> }[] = [
  { name: 'waiting_pace', phase: 'waiting_start', code: 'waiting_pace', stage: 'ready', params: { used: 40, share: 30, next: '14:30', window: 'five_hour' } },
  { name: 'waiting_machine', phase: 'waiting_start', code: 'waiting_machine', stage: 'ready', params: { machine: 'm-1', state: 'offline', machineName: 'Studio computer', since: '09:10' } },
  { name: 'waiting_reader', phase: 'waiting_start', code: 'waiting_reader', stage: 'ready', params: { person: 'Mira', kind: 'reader-only' } },
  { name: 'waiting_retry', phase: 'waiting_start', code: 'waiting_retry', stage: 'ready', params: { until: '10:45' } },
  { name: 'waiting_pm', phase: 'waiting_start', code: 'waiting_pm', stage: 'ready', params: {} },
  { name: 'a held task with a recorded cause', phase: 'held', code: 'held', stage: 'held', params: { why: 'the owner paused it' } },
];

for (const c of CASES) {
  test(`${c.name}: the card and the detail say the same, and say the cause as recorded`, async (t) => {
    const s = setup({ app: { now: () => NOW } }); t.after(s.close);
    await s.login();
    const machine = joinMachine(s.db);
    seedProject(s.db, machine.machine_id);
    s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
    addTask(s.db, 'N-1', 1, { stage: c.stage });
    setPhase(s.db, getTask(s.db, 'N-1')!, { phase: c.phase, cause: { code: c.code, params: c.params } as never }, T0);

    const expected = words(c.code, c.params as never);
    const cause = one<{ cause_code: string; cause_tech: string; cause_plain: string }>(s.db, "SELECT cause_code, cause_tech, cause_plain FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
    assert.equal(cause.cause_code, c.code);
    assert.equal(cause.cause_tech, expected.tech);
    assert.equal(cause.cause_plain, expected.plain);
    assert.ok(cause.cause_plain.length > 0 && cause.cause_tech.length > 0);

    const detail = await s.call('GET', '/api/tasks/N-1');
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    const status = (detail.json as TaskDetail).status;
    assert.ok(status.plain.startsWith(cause.cause_plain), `plain says the cause: ${status.plain}`);
    assert.ok(status.tech.startsWith(cause.cause_tech), `tech says the cause: ${status.tech}`);

    const board = await s.call('GET', `/api/now?since=${T0 - 600 * MIN}`);
    assert.equal(board.status, 200, JSON.stringify(board.json));
    const card = (board.json as NowAnswer).cards.find((x) => x.id === 'N-1');
    if (c.stage === 'held') { assert.equal(card, undefined, 'a held task is not on the board; its detail is the one place that says it'); return; }
    assert.ok(card, 'N-1 has a card on Now');
    assert.deepEqual(status, card.status);
  });
}

test('waiting_pm on a task in triage (where the engine records it): the card and the detail say the same', async (t) => {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  addTask(s.db, 'N-1', 1, { stage: 'triage' });
  setPhase(s.db, getTask(s.db, 'N-1')!, { phase: 'waiting_start', cause: { code: 'waiting_pm', params: {} } }, T0);
  const detail = await s.call('GET', '/api/tasks/N-1');
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  const status = (detail.json as TaskDetail).status;
  assert.ok(status.plain.length > 0 && status.tech.length > 0);
  const board = await s.call('GET', `/api/now?since=${T0 - 600 * MIN}`);
  const card = (board.json as NowAnswer).cards.find((x) => x.id === 'N-1');
  assert.equal(card, undefined, 'a task in triage has no card on Now; its detail says why it waits');
});
