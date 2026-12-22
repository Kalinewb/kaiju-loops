// GET /api/now: a card says when the stuck detector finds its task not moving, and why, in both wordings.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { words } from '../shared/words.ts';
import type { NowAnswer } from '../shared/now.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = T0 + 6 * HOUR;
const DAY = T0 - 10 * HOUR;

async function server(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  seedProject(s.db, machine.machine_id, {});
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  const now = async (): Promise<NowAnswer> => {
    const r = await s.call('GET', `/api/now?since=${DAY}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  return { ...s, now };
}
const since = (db: DatabaseSync, id: string, at: number) => db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(at, id);
const failed = (db: DatabaseSync, id: string, n: number) =>
  db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code, fail_tech, fail_plain) VALUES (?,?,?,?,?,'checks_failed',1,'checks_failed','checks failed','The tests did not pass.')")
    .run(`${id}-a${n}`, id, n, T0, T0 + n);
const card = (a: NowAnswer, id: string) => a.cards.find((c) => c.id === id)!;

test('a task five hours in building says it has been there too long', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'building' }); since(s.db, 'N-2', NOW - 5 * HOUR);
  const w = words('stuck_long_stage', { stage: 'building', hours: 5 });
  const stuck = card(await s.now(), 'N-2').stuck!;
  assert.equal(stuck.plain, w.plain);
  assert.equal(stuck.tech, w.tech);
});

test('a ready task that failed the same way twice says so, without the failure code in its plain words', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'ready' });
  failed(s.db, 'N-2', 1); failed(s.db, 'N-2', 2);
  const w = words('stuck_same_failure', { times: 2, fail: 'checks_failed' });
  const stuck = card(await s.now(), 'N-2').stuck!;
  assert.equal(stuck.plain, w.plain);
  assert.equal(stuck.tech, w.tech);
  assert.equal(stuck.plain.includes('checks_failed'), false);
});

test('a task building for ten minutes with no failures has no stuck key at all', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'building' }); since(s.db, 'N-2', NOW - 10 * MIN);
  assert.equal('stuck' in card(await s.now(), 'N-2'), false);
});

test('a merged task is never stuck, whatever its attempts were', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare('UPDATE tasks SET merged_at=? WHERE id=?').run(NOW - HOUR, 'N-2');
  failed(s.db, 'N-2', 1); failed(s.db, 'N-2', 2);
  assert.equal('stuck' in card(await s.now(), 'N-2'), false);
});
