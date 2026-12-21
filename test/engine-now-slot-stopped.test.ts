// GET /api/now: the "waiting for a slot" figure counts only tasks whose loop is running, so it never blames a busy
// engineer for a task whose card says the loop is stopped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { WordParams } from '../shared/words.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;
const DAY = T0 - 10 * 60 * MIN;
const SLOT = { tech: 'no free engineer slot (2 of 2 busy)', plain: 'Waiting for a free engineer: all 2 are busy.' };

async function server(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=4').run();
  seedProject(s.db, machine.machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  const now = async (): Promise<NowAnswer> => {
    const r = await s.call('GET', `/api/now?since=${DAY}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  return { ...s, now, machineId: machine.machine_id };
}
const slotPhase = (s: { db: Parameters<typeof setPhase>[0] }, id: string, project: string, minutesAgo: number, cause: WordParams = { busy: 2, max: 2 }) =>
  setPhase(s.db, { id, project_id: project }, { phase: 'waiting_slot', cause: { code: 'waiting_slot', params: cause } }, NOW - minutesAgo * MIN);

test('a stopped loop: the figure counts nothing, and the card still says the loop is stopped', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1); slotPhase(s, 'N-1', 'p1', 30);
  s.db.prepare("UPDATE loops SET state='stopped'").run();
  const a = await s.now();
  assert.equal(a.figures.slot.count, 0);
  assert.deepEqual(a.figures.slot.cause, { tech: 'nothing waiting', plain: 'Nothing is waiting.' });
  assert.notDeepEqual(a.figures.slot.cause, SLOT);
  const status = a.cards.find((c) => c.id === 'N-1')!.status;
  assert.match(status.plain, /stopped/i);
  assert.doesNotMatch(status.plain, /engineer/i);
});

test('a running loop: the same task is counted with its recorded cause', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1); slotPhase(s, 'N-1', 'p1', 30);
  const { figures } = await s.now();
  assert.equal(figures.slot.count, 1);
  assert.deepEqual(figures.slot.cause, SLOT);
});

test('one running and one stopped project: only the running project is counted, and its task gives the cause', async (t) => {
  const s = await server(t);
  s.db.prepare('INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES (?,?,?,?,?,?,?)').run('p2', 'M', 'Moth', null, s.machineId, 'development', T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','stopped',3,2)").run();
  addTask(s.db, 'N-1', 1); slotPhase(s, 'N-1', 'p1', 10, { busy: 2, max: 2 });
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('M-1','p2',1,'Moth task','','ready',?,'medium','feature',?,'[]',?,?)").run(T0, '[{"cmd":"true","expect":"exit0"}]', T0, T0);
  slotPhase(s, 'M-1', 'p2', 50, { busy: 3, max: 3 });
  const { figures } = await s.now();
  assert.equal(figures.slot.count, 1, 'the longest wait is in the stopped project and is not counted');
  assert.deepEqual(figures.slot.cause, SLOT);
});
