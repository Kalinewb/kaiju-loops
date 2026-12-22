// A task's card on Now and its detail say the same place in the queue, and the same reason when the loop is not running.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { words } from '../shared/words.ts';
import { setPhase, getTask } from '../server/engine/apply.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;

/** A running loop with two ready tasks, N-1 taken before N-2, each with a plain wait for its turn recorded. */
async function twoReady(t: TestContext) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  seedProject(s.db, machine.machine_id);
  addTask(s.db, 'N-2', 2);
  for (const id of ['N-1', 'N-2']) setPhase(s.db, getTask(s.db, id)!, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, T0);
  return s;
}

/** The task's status, after checking that its card on Now and its detail say the same. */
async function sameStatus(s: Awaited<ReturnType<typeof twoReady>>, id: string) {
  const board = await s.call('GET', `/api/now?since=${T0 - 600 * MIN}`);
  assert.equal(board.status, 200, JSON.stringify(board.json));
  const card = (board.json as NowAnswer).cards.find((c) => c.id === id);
  assert.ok(card, `${id} has a card on Now`);
  const detail = await s.call('GET', `/api/tasks/${id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  const status = (detail.json as TaskDetail).status;
  assert.deepEqual(status, card.status);
  return status;
}

test('the second ready task: the card and the detail give the same place in the queue', async (t) => {
  const s = await twoReady(t);
  const place = words('waiting_start', { ahead: 1 });
  const status = await sameStatus(s, 'N-2');
  assert.ok(status.plain.startsWith(place.plain), `plain says the place: ${status.plain}`);
  assert.ok(status.tech.startsWith(place.tech), `tech says the place: ${status.tech}`);
  const first = await sameStatus(s, 'N-1');
  assert.ok(!first.plain.startsWith(place.plain), `the first task has nothing ahead: ${first.plain}`);
  assert.ok(!first.tech.startsWith(place.tech), `the first task has nothing ahead: ${first.tech}`);
});

for (const [state, code] of [['stopped', 'loop_stopped_owner'], ['stopping', 'loop_stopping']] as const) {
  test(`a ${state} loop: the card and the detail give the loop's reason, not a wait for a turn`, async (t) => {
    const s = await twoReady(t);
    const why = words(code);
    s.db.prepare("UPDATE loops SET state=?, state_reason_code=?, state_reason_tech=?, state_reason_plain=? WHERE project_id='p1'")
      .run(state, why.code, why.tech, why.plain);
    const turn = words('waiting_start');
    // N-2 has a task ahead of it, so the loop's reason must also win over the place in the queue.
    for (const id of ['N-1', 'N-2']) {
      const status = await sameStatus(s, id);
      assert.ok(status.plain.startsWith(why.plain), `${id} plain says why: ${status.plain}`);
      assert.ok(status.tech.startsWith(why.tech), `${id} tech says why: ${status.tech}`);
      // Without the full stop and the count, so that the wording with tasks ahead is ruled out too.
      assert.ok(!status.plain.startsWith(turn.plain.replace(/\.$/, '')), `${id} plain: ${status.plain}`);
      assert.ok(!status.tech.startsWith(turn.tech), `${id} tech: ${status.tech}`);
    }
  });
}
