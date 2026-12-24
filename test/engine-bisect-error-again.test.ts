// A search for the change that broke the main line that was broken off by a fault of the computer or the network (a last
// step 'error') is no answer: it is tried again after a rest, within 3 jobs for the red commit. Jobs are handed out by
// takeBisect and ended through the real finish path. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const [GREEN, RED, REVERT] = ['0', 'a', 'b'].map((ch) => ch.repeat(40)) as [string, string, string];

const NOT_RUN: FinishRequest = { result: { outcome: 'not_run', detail: 'The project\'s repository could not be reached, so nothing was looked at.' } };
const ran = (codes: string[], o: { culprit?: string; revert_sha?: string } = {}): FinishRequest => ({ result: {
  outcome: 'done', culprit: o.culprit ?? null, revert_sha: o.revert_sha ?? null, suspects: [], outcomes: codes.map((code) => ({ code, tech: code })),
} });
const COULD_NOT_RUN = ran(['could_not_run']);
const ERROR = ran(['error']);
const REVERTED = ran(['culprit_found', 'reverted'], { culprit: 'N-2', revert_sha: REVERT });

/** A Maintained project on a running loop, red on RED, with the merged task N-2 as what broke it. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=? WHERE id='N-2'").run(T0 - 1000, RED);
  const redRun = (id: string, sha: string, from: string, at: number) => s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES (?,'p1',?,?,?,?,'red','[]')")
    .run(id, sha, from, at - 100, at);
  redRun('b1', RED, GREEN, T0 - 400);
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  const take = () => takeBisect(ctx, new Outbox(), { id: m.machine_id });
  const finish = (id: string, req: FinishRequest) => assert.deepEqual(finishWork(ctx, m.machine_id, id, req), { ok: true, ignored: false });
  /** Takes the next job, which there must be, and ends it. */
  const attempt = (req: FinishRequest) => { const job = take(); assert.ok(job, 'a bisect job is made'); finish(job.id, req); return job.id; };
  const stage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-2'")!.stage;
  const jobs = () => all<{ id: string; state: string }>(s.db, "SELECT id, state FROM jobs WHERE kind='bisect' ORDER BY rowid");
  const events = (code: string) => all<{ text_tech: string; text_plain: string }>(s.db, "SELECT text_tech, text_plain FROM events WHERE project_id='p1' AND text_code=? ORDER BY rowid", code);
  return { s, c, take, attempt, stage, jobs, events };
}

for (const [name, answer] of [['error', ERROR], ['culprit_found and then error', ran(['culprit_found', 'error'], { culprit: 'N-2' })]] as const) {
  test(`after a search that ended on ${name}, the next job comes at 30 minutes and not one millisecond before`, (t) => {
    const w = world(); t.after(w.s.close);
    w.attempt(answer);
    assert.equal(w.events('error').length, 1, 'the try has its own line in the story');
    assert.equal(w.stage(), 'merged');
    assert.equal(w.take(), null, 'none at once');
    w.c.tick(30 * MIN - 1);
    assert.equal(w.take(), null);
    assert.equal(w.jobs().length, 1);
    w.c.tick(1);
    assert.ok(w.take());
    assert.equal(w.jobs().length, 2);
  });
}

test('a second try that takes the change out ends the search, and the task is ready again', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(ERROR);
  w.c.tick(30 * MIN);
  w.attempt(REVERTED);
  assert.equal(w.stage(), 'ready');
  w.c.tick(24 * 60 * MIN);
  assert.equal(w.take(), null);
  assert.equal(w.jobs().length, 2);
  assert.equal(w.events('bisect_given_up').length, 0);
});

for (const [name, answers] of [['three errors', [ERROR, ERROR, ERROR]], ['one error, one not run and one could_not_run', [ERROR, NOT_RUN, COULD_NOT_RUN]]] as const) {
  test(`${name} make no fourth job and say so exactly once`, (t) => {
    const w = world(); t.after(w.s.close);
    for (const answer of answers) {
      w.attempt(answer);
      w.c.tick(30 * MIN);
    }
    assert.equal(w.events('bisect_given_up').length, 0);
    for (let i = 0; i < 5; i++) { assert.equal(w.take(), null); w.c.tick(30 * MIN); }
    assert.equal(w.jobs().length, 3);
    const [e, ...rest] = w.events('bisect_given_up');
    assert.equal(rest.length, 0);
    assert.equal(e!.text_plain, words('bisect_given_up').plain);
  });
}

for (const code of ['push_failed', 'revert_conflict', 'main_rewritten', 'flaky']) {
  test(`a last step '${code}' stays final, also when an earlier step was 'error'`, (t) => {
    for (const steps of [[code], ['error', code]]) {
      const w = world(); t.after(w.s.close);
      w.attempt(ran(steps, { culprit: 'N-2' }));
      w.c.tick(24 * 60 * MIN);
      assert.equal(w.take(), null, steps.join());
      assert.equal(w.jobs().length, 1, steps.join());
      assert.equal(w.events('bisect_given_up').length, 0, steps.join());
    }
  });
}

test('a second try that finds the change already gone ends the search and changes no task', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(ran(['culprit_found', 'error'], { culprit: 'N-2' }));
  w.c.tick(30 * MIN);
  const before = all(w.s.db, 'SELECT * FROM tasks ORDER BY id');
  w.attempt(ran(['culprit_found', 'already_gone'], { culprit: 'N-2' }));
  assert.deepEqual(all(w.s.db, 'SELECT * FROM tasks ORDER BY id'), before);
  w.c.tick(24 * 60 * MIN);
  assert.equal(w.take(), null);
  assert.equal(w.jobs().length, 2);
  assert.equal(w.events('bisect_given_up').length, 0);
});
