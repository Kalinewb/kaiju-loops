// Now's idle line when all started work waits for tests, a review, a reader or a red main line: it says that wait, and a
// stopping loop says it after its own sentence. Worked out when read.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import type { Words } from '../shared/api.ts';
import type { Cause } from '../shared/flow.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const WAITS: [Cause, string][] = [
  [{ code: 'waiting_tests', params: {} }, 'tests'],
  [{ code: 'waiting_review', params: {} }, 'review'],
  [{ code: 'waiting_red', params: {} }, 'merging'],
  [{ code: 'waiting_reader', params: {} }, 'review'],
];
const [TESTS, REVIEW] = [WAITS[0]![0], WAITS[1]![0]];

/** A loop in this state on one computer, with no ready task. */
async function world(t: TestContext, state: 'running' | 'stopping' = 'running') {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const { machine_id: machine } = joinMachine(s.db);
  seedProject(s.db, machine);
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare('UPDATE loops SET state=?').run(state);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  await s.login();
  let seq = 0;
  const task = (stage: string) => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { stage, files: [`f${seq}`] });
    return id;
  };
  const waits = (cause: Cause, stage: string, since = T0) => {
    const phase = cause.code === 'waiting_tests' || cause.code === 'waiting_red' ? cause.code : 'waiting_start';
    setPhase(s.db, { id: task(stage), project_id: 'p1' }, { phase, cause }, since);
  };
  const asleep = () => s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(T0, machine);
  const idle = async (): Promise<Words> => {
    const res = await s.call('GET', '/api/now?since=0');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return (res.json as NowAnswer).figures.idle;
  };
  return { task, waits, asleep, idle };
}

const both = ({ tech, plain }: Words) => ({ tech, plain });
const said = (cause: Cause) => both(words(cause.code, cause.params));
const stopping = words('loop_stopping');
const stoppingAnd = (cause: Cause): Words => {
  const why = words(cause.code, cause.params);
  return { tech: `${stopping.tech} · ${why.tech}`, plain: `${stopping.plain} ${why.plain}` };
};

for (const [cause, stage] of WAITS) {
  test(`a running loop whose only started task has ${cause.code} says so`, async (t) => {
    const w = await world(t);
    w.waits(cause, stage);
    assert.deepEqual(await w.idle(), said(cause));
  });

  test(`a stopping loop whose only started task has ${cause.code} says it after its own sentence`, async (t) => {
    const w = await world(t, 'stopping');
    w.waits(cause, stage);
    assert.deepEqual(await w.idle(), both(stoppingAnd(cause)));
  });
}

test('beside started work that moves, a running loop says nothing is ready', async (t) => {
  const w = await world(t);
  w.waits(TESTS, 'tests');
  w.task('merging');
  assert.deepEqual(await w.idle(), both(words('idle_nothing_ready')));
});

test('of two causes the longest wait is said', async (t) => {
  const w = await world(t);
  w.waits(TESTS, 'tests', T0 + 2000);
  w.waits(REVIEW, 'review', T0 + 1000);
  assert.deepEqual(await w.idle(), said(REVIEW));
});

test('beside started work that moves, a stopping loop says only that it is stopping', async (t) => {
  const w = await world(t, 'stopping');
  w.waits(TESTS, 'tests');
  w.task('merging');
  assert.deepEqual(await w.idle(), both(stopping));
});

test("a stopping loop with all work on an away computer names the computer alone", async (t) => {
  const w = await world(t, 'stopping');
  w.waits(TESTS, 'tests');
  w.asleep();
  const away = words('waiting_machine_away', { machineName: 'Laptop', since: new Date(T0).toISOString().slice(11, 16) });
  assert.deepEqual(await w.idle(), both(away));
});
