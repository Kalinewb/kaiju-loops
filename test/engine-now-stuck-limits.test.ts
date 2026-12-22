// A task's card, its detail and the lead all judge "stuck" by the stuck limits stored on its own loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { words } from '../shared/words.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const HOUR = 3_600_000;
const NOW = T0 + 6 * HOUR;
const DAY = T0 - 10 * HOUR;

async function server(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  seedProject(s.db, machine.machine_id, {});
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  const both = async (id: string) => {
    const n = await s.call('GET', `/api/now?since=${DAY}`);
    const d = await s.call('GET', `/api/tasks/${id}`);
    assert.equal(n.status, 200); assert.equal(d.status, 200);
    return { card: (n.json as NowAnswer).cards.find((c) => c.id === id)!, detail: d.json as TaskDetail };
  };
  return { ...s, both };
}
const since = (db: DatabaseSync, id: string, at: number) => db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(at, id);
const limits = (db: DatabaseSync, hours: number | null, failures: number | null) =>
  db.prepare("UPDATE loops SET stuck_hours=?, stuck_failures=? WHERE project_id='p1'").run(hours, failures);
const failed = (db: DatabaseSync, id: string, n: number) =>
  db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code, fail_tech, fail_plain) VALUES (?,?,?,?,?,'checks_failed',1,'checks_failed','checks failed','The tests did not pass.')")
    .run(`${id}-a${n}`, id, n, T0, T0 + n);

test('a stored one-hour limit makes a task two hours in building stuck on card and detail alike', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'building' }); since(s.db, 'N-2', NOW - 2 * HOUR);
  limits(s.db, 1, null);
  const w = words('stuck_long_stage', { stage: 'building', hours: 2 });
  const { card, detail } = await s.both('N-2');
  assert.equal(card.stuck!.plain, w.plain); assert.equal(card.stuck!.tech, w.tech);
  assert.deepEqual(detail.stuck, card.stuck);
});

test('with no stored limits the same task is not stuck on card or detail', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'building' }); since(s.db, 'N-2', NOW - 2 * HOUR);
  limits(s.db, null, null);
  const { card, detail } = await s.both('N-2');
  assert.equal('stuck' in card, false); assert.equal('stuck' in detail, false);
});

test('a stored limit of three failures: two are not stuck, a third identical one is', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'ready' });
  limits(s.db, null, 3);
  failed(s.db, 'N-2', 1); failed(s.db, 'N-2', 2);
  let r = await s.both('N-2');
  assert.equal('stuck' in r.card, false); assert.equal('stuck' in r.detail, false);
  failed(s.db, 'N-2', 3);
  r = await s.both('N-2');
  const w = words('stuck_same_failure', { times: 3, fail: 'checks_failed' });
  assert.equal(r.card.stuck!.plain, w.plain); assert.equal(r.card.stuck!.tech, w.tech);
  assert.deepEqual(r.detail.stuck, r.card.stuck);
});

test('a stored limit of zero hours is out of range and the default four hours applies', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'building' });
  limits(s.db, 0, null);
  since(s.db, 'N-2', NOW - 2 * HOUR);
  let r = await s.both('N-2');
  assert.equal('stuck' in r.card, false); assert.equal('stuck' in r.detail, false);
  since(s.db, 'N-2', NOW - 5 * HOUR);
  r = await s.both('N-2');
  assert.ok(r.card.stuck); assert.deepEqual(r.detail.stuck, r.card.stuck);
});

test('limits are per loop: another project with no stored limits is not stuck', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'building' }); since(s.db, 'N-2', NOW - 2 * HOUR);
  limits(s.db, 1, null);
  const machine = s.db.prepare('SELECT machine_id FROM projects WHERE id=?').get('p1') as { machine_id: string };
  s.db.prepare('INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES (?,?,?,?,?,?,?)')
    .run('p2', 'P2', 'Second', 'https://example.test/p2.git', machine.machine_id, 'development', T0);
  s.db.prepare("INSERT INTO loops (project_id, state) VALUES ('p2','running')").run();
  s.db.prepare('INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('Q-1', 'p2', 1, 'Other', '', 'building', NOW - 2 * HOUR, 'medium', 'feature', '[{"cmd":"true","expect":"exit0"}]', '[]', T0, T0);
  const a = await s.both('N-2'); const b = await s.both('Q-1');
  assert.ok(a.card.stuck); assert.deepEqual(a.detail.stuck, a.card.stuck);
  assert.equal('stuck' in b.card, false); assert.equal('stuck' in b.detail, false);
});
