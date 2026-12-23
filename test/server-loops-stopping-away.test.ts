// A loop that is stopping on a computer that is asleep cannot finish its started tasks, so it says the computer is away,
// in the list and in the reply to Stop. The stored reason stays, and a second Stop still ends the loop at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { expireLeases } from '../server/engine/leases.ts';
import { heartbeat } from '../server/engine/machines.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  seedProject(s.db, machine);
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("UPDATE loops SET goal='steady'").run();
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  addTask(s.db, 'N-1', 1, { stage: 'tests' });
  const beat = () => heartbeat(s.db, machine, [], c.now, ctx.leaseMs);
  beat();
  const heard = c.now;
  const sleep = () => { c.tick(121_000); expireLeases(ctx); };
  const entry = async () => (await s.call('GET', '/api/loops')).json.loops.find((l: any) => l.project_id === 'p1');
  const stop = async () => (await s.call('POST', '/api/loops/p1/stop')).json;
  const stored = () => one<{ state_reason_code: string }>(s.db, "SELECT state_reason_code FROM loops WHERE id='p1'").state_reason_code;
  return { ...s, beat, heard, sleep, entry, stop, stored, machine };
}

function assertAway(loop: any, heard: number) {
  assert.equal(loop.state, 'stopping');
  assert.equal(loop.reason.code, 'loop_stopping_away');
  assert.equal(loop.reason.tech, `stopping · machine asleep since ${timeOfDay(heard)}`);
  assert.equal(loop.reason.plain, `Stopping, but its computer "Laptop" has not answered since ${timeOfDay(heard)}. The tasks it has started go on when it is back. Press Stop again to stop it now.`);
  assert.equal('ramp' in loop, false);
}

test('a stopping loop on an asleep machine says so until it answers again, and a second Stop ends it', async (t) => {
  const s = await world(t);
  assert.equal((await s.stop()).reason.code, 'loop_stopping');
  s.sleep();
  assertAway(await s.entry(), s.heard);
  assert.equal(s.stored(), 'loop_stopping', 'worked out on read, not stored');
  s.beat();
  assert.equal((await s.entry()).reason.code, 'loop_stopping');
  s.sleep();
  const stopped = await s.stop();
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.reason.code, 'loop_stopped_owner');
});

test('the reply to a Stop that makes the loop stopping on an asleep machine says the computer is away', async (t) => {
  const s = await world(t);
  s.sleep();
  assertAway(await s.stop(), s.heard);
  assert.equal(s.stored(), 'loop_stopping');
});

test('an offline machine, and another project\'s asleep machine, change nothing', async (t) => {
  const s = await world(t);
  await s.stop();
  s.db.prepare("UPDATE machines SET state='offline' WHERE id=?").run(s.machine);
  assert.equal((await s.entry()).reason.code, 'loop_stopping');
  s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(s.machine);
  s.db.prepare("INSERT INTO machines (id, name, state, last_seen_at) VALUES ('other', 'Other', 'asleep', ?)").run(T0);
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p2', 'O', 'Other', 'other', ?)").run(T0);
  assert.equal((await s.entry()).reason.code, 'loop_stopping');
});

test('the words are whole sentences with no name and no time', () => {
  const w = words('loop_stopping_away');
  assert.equal(w.plain, 'Stopping, but its computer has not answered. The tasks it has started go on when it is back. Press Stop again to stop it now.');
  assert.equal(w.tech, 'stopping · machine asleep');
});
