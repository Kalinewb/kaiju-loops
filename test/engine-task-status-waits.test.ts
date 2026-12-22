// A task in any of the eight waits says the same words, with its recorded cause, on Now's card and in the task's detail.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { PhaseName } from '../shared/flow.ts';
import { setPhase, getTask } from '../server/engine/apply.ts';
import { T0, addTask, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;

const WAITS: { phase: PhaseName; stage: string; params: Record<string, unknown> }[] = [
  { phase: 'waiting_start', stage: 'ready', params: {} },
  { phase: 'waiting_tests', stage: 'tests', params: { ahead: 2 } },
  { phase: 'waiting_review', stage: 'review', params: { ahead: 1 } },
  { phase: 'waiting_red', stage: 'ready', params: { project: 'Notch', failing: 2 } },
  { phase: 'waiting_slot', stage: 'ready', params: { busy: 2, max: 2 } },
  { phase: 'waiting_overlap', stage: 'ready', params: { other: 'N-9', otherTitle: 'Rework the login' } },
  { phase: 'waiting_limit', stage: 'ready', params: {} },
  { phase: 'waiting_deps', stage: 'ready', params: { deps: 'N-8', count: 1 } },
];

for (const w of WAITS) {
  test(`${w.phase}: the card and the detail say the same, and say the recorded cause`, async (t) => {
    const s = setup({ app: { now: () => NOW } }); t.after(s.close);
    await s.login();
    const machine = joinMachine(s.db);
    seedProject(s.db, machine.machine_id);
    s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
    addTask(s.db, 'N-1', 1, { stage: w.stage });
    setPhase(s.db, getTask(s.db, 'N-1')!, { phase: w.phase, cause: { code: w.phase, params: w.params } as never }, T0);
    const cause = one<{ cause_code: string; cause_tech: string; cause_plain: string }>(s.db, "SELECT cause_code, cause_tech, cause_plain FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
    assert.equal(cause.cause_code, w.phase);
    assert.ok(cause.cause_plain.length > 0 && cause.cause_tech.length > 0);

    const board = await s.call('GET', `/api/now?since=${T0 - 600 * MIN}`);
    assert.equal(board.status, 200, JSON.stringify(board.json));
    const card = (board.json as NowAnswer).cards.find((c) => c.id === 'N-1');
    assert.ok(card, 'N-1 has a card on Now');
    const detail = await s.call('GET', '/api/tasks/N-1');
    assert.equal(detail.status, 200);
    const status = (detail.json as TaskDetail).status;
    assert.deepEqual(status, card.status);
    assert.ok(status.plain.length > 0 && status.tech.length > 0);
    assert.ok(status.plain.startsWith(cause.cause_plain), `plain says the cause: ${status.plain}`);
    assert.ok(status.tech.startsWith(cause.cause_tech), `tech says the cause: ${status.tech}`);
  });
}
