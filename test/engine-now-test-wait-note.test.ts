// The note under the Now figures: why so many wait for the tests (docs/design/screens.md, Now).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createJob } from '../server/engine/jobs.ts';
import { testRunLine, testWaitNote } from '../shared/now-status.ts';
import type { NowAnswer } from '../shared/now.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const PLAIN = 'Why so many wait: one test run takes about 43 minutes and only one runs at a time.';

async function world(t: { after: (f: () => void) => void }, slots = 1) {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db).machine_id;
  seedProject(s.db, m);
  s.db.prepare('UPDATE machines SET test_slots=?').run(slots);
  const now = async (q = ''): Promise<NowAnswer> => {
    const r = await s.call('GET', `/api/now?since=${T0 - 36e5}${q}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  return { ...s, m, now };
}

const queue = (db: DatabaseSync, m: string, n: number, projectId = 'p1') => { for (let i = 0; i < n; i++) createJob(db, { kind: 'checks', projectId, machineId: m }, T0 + i); };
function history(db: DatabaseSync, m: string, minutes: number[], projectId = 'p1') {
  for (const d of minutes) {
    const job = createJob(db, { kind: 'checks', projectId, machineId: m }, T0 - 1000);
    db.prepare("UPDATE jobs SET state='done' WHERE id=?").run(job);
    db.prepare("INSERT INTO check_runs (id, job_id, layer, cmd, cached, duration_ms) VALUES (?,?,'own','test',0,?)").run(randomUUID(), job, d * MIN);
  }
}

test('three queued test runs on a one-slot machine say why', async (t) => {
  const w = await world(t);
  history(w.db, w.m, [40, 43, 50]);
  queue(w.db, w.m, 3);
  const { figures } = await w.now();
  assert.equal(figures.note?.plain, PLAIN);
  assert.equal(figures.note?.tech, 'test queue on Laptop: 3 queued, median run 43 min over 3 runs, test_slots 1');
});

test('two slots say so', async (t) => {
  const w = await world(t, 2);
  history(w.db, w.m, [43]);
  queue(w.db, w.m, 3);
  assert.match((await w.now()).figures.note!.plain, /only 2 run at a time\.$/);
});

test('one queued run, or no history, has no note', async (t) => {
  const w = await world(t);
  history(w.db, w.m, [43]);
  queue(w.db, w.m, 1);
  assert.equal((await w.now()).figures.note, undefined);
  const x = await world(t);
  queue(x.db, x.m, 3);
  assert.equal((await x.now()).figures.note, undefined);
});

test("another project's queue is left out of this project's Now", async (t) => {
  const w = await world(t);
  w.db.prepare("INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES ('p2','Q','Other',NULL,?,'development',?)").run(w.m, T0);
  history(w.db, w.m, [43], 'p2');
  queue(w.db, w.m, 3, 'p2');
  assert.equal((await w.now('&project=p1')).figures.note, undefined);
  assert.equal((await w.now('&project=p2')).figures.note?.plain, PLAIN);
  assert.equal((await w.now()).figures.note?.plain, PLAIN);
});

test('testRunLine words one and many slots and one minute', () => {
  assert.equal(testRunLine(43, 1), 'one test run takes about 43 minutes and only one runs at a time');
  assert.equal(testRunLine(43, 2), 'one test run takes about 43 minutes and only 2 run at a time');
  assert.equal(testRunLine(1, 1), 'one test run takes about 1 minute and only one runs at a time');
});

test('testWaitNote is null without a crowd, a slot or a history', () => {
  const o = { minutes: 43, slots: 1, waiting: 3, samples: 5, machine: 'Laptop' };
  assert.equal(testWaitNote({ ...o, waiting: 1 }), null);
  assert.equal(testWaitNote({ ...o, slots: 0 }), null);
  assert.equal(testWaitNote({ ...o, minutes: null }), null);
  assert.deepEqual(testWaitNote(o), { code: 'tests_wait_note', plain: PLAIN, tech: 'test queue on Laptop: 3 queued, median run 43 min over 5 runs, test_slots 1' });
});
