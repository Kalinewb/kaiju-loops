// While the rest after a search with no answer runs, the project's story says when VibMngr looks again: one line for each
// such search. Jobs are handed out by takeBisect and ended through the real finish and lease paths. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const [GREEN, RED, REVERT] = ['0', 'a', 'b'].map((ch) => ch.repeat(40)) as [string, string, string];

const NOT_RUN: FinishRequest = { result: { outcome: 'not_run', detail: 'The project\'s repository could not be reached, so nothing was looked at.' } };
const ran = (codes: string[], o: { culprit?: string; revert_sha?: string } = {}): FinishRequest => ({ result: {
  outcome: 'done', culprit: o.culprit ?? null, revert_sha: o.revert_sha ?? null, suspects: [], outcomes: codes.map((code) => ({ code, tech: code })),
} });
const NO_ANSWER: [string, FinishRequest][] = [['was not run', NOT_RUN], ['ended on could_not_run', ran(['could_not_run'])], ['ended on error', ran(['error'])]];

/** A Maintained project on a running loop, red on RED, with the merged task N-2 as what broke it. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=? WHERE id='N-2'").run(T0 - 1000, RED);
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1',?,?,?,?,'red','[]')")
    .run(RED, GREEN, T0 - 500, T0 - 400);
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  let ob = new Outbox();
  const take = () => { ob = new Outbox(); return takeBisect(ctx, ob, { id: m.machine_id }); };
  const finish = (id: string, req: FinishRequest) => assert.deepEqual(finishWork(ctx, m.machine_id, id, req), { ok: true, ignored: false });
  /** Takes the next job, which there must be, and ends it. */
  const attempt = (req: FinishRequest) => { const job = take(); assert.ok(job, 'a bisect job is made'); finish(job.id, req); return job.id; };
  const events = (code: string) => all<{ kind: string; task_id: string | null; text_tech: string; text_plain: string; data: string }>(s.db,
    "SELECT kind, task_id, text_tech, text_plain, data FROM events WHERE project_id='p1' AND text_code=? ORDER BY rowid", code);
  const again = () => events('bisect_again');
  return { s, c, ctx, take, finish, attempt, events, again, outbox: () => ob };
}

/** The line for a search that ended at `ended`, in both wordings. */
function assertLine(line: { kind: string; task_id: string | null; text_tech: string; text_plain: string; data: string }, ended: number, job: string) {
  const at = timeOfDay(ended + 30 * MIN);
  assert.equal(line.kind, 'red');
  assert.equal(line.task_id, null);
  assert.equal(line.text_plain, `The main line is still red. The search for the change that broke it gave no answer, so VibMngr looks again at ${at}.`);
  assert.equal(line.text_tech, `red main line: no answer from the bisect, the next job is made at ${at}`);
  assert.deepEqual(JSON.parse(line.data), { after_job: job });
}

for (const [name, answer] of NO_ANSWER) {
  test(`after a search that ${name}, one line says when VibMngr looks again, and the job still comes then`, (t) => {
    const w = world(); t.after(w.s.close);
    const ended = w.c.now;
    const id = w.attempt(answer);
    assert.equal(w.again().length, 0, 'the line comes with the next claim');
    w.c.tick(MIN);
    assert.equal(w.take(), null);
    assert.equal(w.again().length, 1);
    const told: unknown[] = [];
    w.outbox().flush((msg) => told.push(msg));
    assert.deepEqual(told, [{ topic: 'events', project: 'N' }], 'the open screens are told');
    assertLine(w.again()[0]!, ended, id);
    for (let i = 0; i < 20; i++) { w.c.tick(MIN); assert.equal(w.take(), null); }
    assert.equal(w.again().length, 1);
    w.c.tick(9 * MIN - 1);
    assert.equal(w.take(), null);
    w.c.tick(1);
    const job = w.take();
    assert.ok(job);
    assert.equal(w.again().length, 1);
    const lines = () => all(w.s.db, "SELECT 1 FROM events WHERE json_extract(data, '$.job_id') = ?", job.id).length;
    assert.equal(lines(), 0);
    w.finish(job.id, ran(['flaky']));
    assert.equal(lines(), 1, 'the end of the job still writes its own line');
    assert.equal(w.events('flaky').length, 1);
  });
}

test('each search without an answer has its own line and time, and after the third only the giving up is said', (t) => {
  const w = world(); t.after(w.s.close);
  const first = w.c.now;
  const a = w.attempt(NOT_RUN);
  assert.equal(w.take(), null);
  w.c.tick(45 * MIN);
  const second = w.c.now;
  const b = w.attempt(ran(['could_not_run']));
  assert.equal(w.take(), null);
  assert.equal(w.again().length, 2);
  assertLine(w.again()[0]!, first, a);
  assertLine(w.again()[1]!, second, b);
  w.c.tick(30 * MIN);
  w.attempt(NOT_RUN);
  for (let i = 0; i < 20; i++) { assert.equal(w.take(), null); w.c.tick(MIN); }
  assert.equal(w.again().length, 2);
  assert.equal(w.events('bisect_given_up').length, 1);
});

test('a search with an answer, or one that was lost or failed, writes no such line', (t) => {
  for (const answer of [ran(['flaky']), ran(['culprit_found', 'reverted'], { culprit: 'N-2', revert_sha: REVERT }), ran(['push_failed'])]) {
    const w = world(); t.after(w.s.close);
    w.attempt(answer);
    assert.equal(w.take(), null);
    assert.equal(w.again().length, 0);
  }
  const failed = world(); t.after(failed.s.close);
  failed.attempt({ error: 'the runner broke' });
  assert.ok(failed.take(), 'followed at once');
  assert.equal(failed.again().length, 0);

  const lost = world(); t.after(lost.s.close);
  assert.ok(lost.take());
  lost.c.tick(lost.ctx.leaseMs + 1);
  assert.equal(expireLeases(lost.ctx).length, 1);
  assert.ok(lost.take(), 'followed at once');
  assert.equal(lost.again().length, 0);
});

test('nothing is written while the loop is stopped, the main line is green or a full test run is going', (t) => {
  const stopped: [string, string][] = [
    ['loop stopped', "UPDATE loops SET state='stopped'"],
    ['green again', "UPDATE projects SET red_since=NULL WHERE id='p1'"],
    ['full test run going', `INSERT INTO batches (id, project_id, sha, from_sha, started_at) VALUES ('b2','p1','${REVERT}','${RED}',${T0})`],
  ];
  for (const [name, sql] of stopped) {
    const w = world(); t.after(w.s.close);
    w.attempt(NOT_RUN);
    assert.ok(w.s.db.prepare(sql).run().changes, name);
    assert.equal(w.take(), null, name);
    assert.equal(w.again().length, 0, name);
  }
});

test('the words read well without a time', () => {
  const t = words('bisect_again');
  assert.equal(t.plain, 'The main line is still red. The search for the change that broke it gave no answer, so VibMngr looks again later.');
  assert.equal(t.tech, 'red main line: no answer from the bisect, the next job is made after a rest');
});
