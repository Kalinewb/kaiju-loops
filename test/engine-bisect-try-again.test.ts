// A search for the change that broke the main line that came back without an answer (not run, or the tests could not run)
// is tried again after a rest, within 3 jobs for the red commit. Jobs are handed out by takeBisect and ended through the
// real finish and lease paths. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const [GREEN, RED, RED_NEXT, REVERT] = ['0', 'a', 'c', 'b'].map((ch) => ch.repeat(40)) as [string, string, string, string];

const NOT_RUN: FinishRequest = { result: { outcome: 'not_run', detail: 'The project\'s repository could not be reached, so nothing was looked at.' } };
const ran = (codes: string[], o: { culprit?: string; revert_sha?: string } = {}): FinishRequest => ({ result: {
  outcome: 'done', culprit: o.culprit ?? null, revert_sha: o.revert_sha ?? null, suspects: [], outcomes: codes.map((code) => ({ code, tech: code })),
} });
const COULD_NOT_RUN = ran(['could_not_run']);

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
  /** Takes the next job and lets its lease run out. */
  const lose = () => { assert.ok(take(), 'a bisect job is made'); c.tick(ctx.leaseMs + 1); assert.equal(expireLeases(ctx).length, 1); };
  const jobs = () => all<{ id: string; state: string }>(s.db, "SELECT id, state FROM jobs WHERE kind='bisect' ORDER BY rowid");
  const events = (code: string) => all<{ text_tech: string; text_plain: string }>(s.db, "SELECT text_tech, text_plain FROM events WHERE project_id='p1' AND text_code=? ORDER BY rowid", code);
  return { s, c, redRun, take, finish, attempt, lose, jobs, events };
}

for (const [name, answer] of [['was not run', NOT_RUN], ['ended on could_not_run', COULD_NOT_RUN], ['ran some steps and then could not run', ran(['culprit_found', 'could_not_run'])]] as const) {
  test(`after a search that ${name}, the next job comes at 30 minutes and not one millisecond before`, (t) => {
    const w = world(); t.after(w.s.close);
    w.attempt(answer);
    assert.equal(w.events('could_not_run').length, 1, 'the try has its own line in the story');
    assert.equal(w.take(), null, 'none at once');
    w.c.tick(30 * MIN - 1);
    assert.equal(w.take(), null);
    assert.equal(w.jobs().length, 1);
    w.c.tick(1);
    assert.ok(w.take());
    assert.equal(w.jobs().length, 2);
    w.c.tick(60 * MIN);
    assert.equal(w.take(), null, 'none while the second job is leased');
    assert.equal(w.events('bisect_given_up').length, 0);
  });
}

test('a search that gave an answer is final, also when an earlier step could not run', (t) => {
  const answers: [string, FinishRequest][] = [
    ['could_not_run before another last step', ran(['could_not_run', 'flaky'])],
    ['reverted', ran(['culprit_found', 'reverted'], { culprit: 'N-2', revert_sha: REVERT })],
    ['flaky', ran(['flaky'])],
    ['no_green', ran(['no_green'])],
  ];
  for (const [name, answer] of answers) {
    const w = world(); t.after(w.s.close);
    w.attempt(answer);
    w.c.tick(24 * 60 * MIN);
    assert.equal(w.take(), null, name);
    assert.equal(w.jobs().length, 1, name);
    assert.equal(w.events('bisect_given_up').length, 0, name);
  }
});

test('a done job whose stored result cannot be read stays final', (t) => {
  for (const stored of ['"text"', 'null', '{}', '{"outcome":"done","outcomes":[null]}']) {
    const w = world(); t.after(w.s.close);
    const id = w.attempt(NOT_RUN);
    w.s.db.prepare('UPDATE jobs SET result=? WHERE id=?').run(stored, id);
    w.c.tick(60 * MIN);
    assert.equal(w.take(), null, stored);
    assert.equal(w.jobs().length, 1, stored);
  }
});

test('three tries without an answer make no fourth job and say so once, at the next claim', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(NOT_RUN);
  w.c.tick(30 * MIN);
  w.attempt(COULD_NOT_RUN);
  w.c.tick(30 * MIN);
  w.attempt(NOT_RUN);
  assert.equal(w.events('bisect_given_up').length, 0);

  assert.equal(w.take(), null);
  assert.equal(w.events('bisect_given_up').length, 1, 'no 30 minutes are waited for');
  w.c.tick(30 * MIN);
  for (let i = 0; i < 5; i++) assert.equal(w.take(), null);
  assert.equal(w.jobs().length, 3);
  assert.equal(w.events('could_not_run').length, 3);
  const [e, ...rest] = w.events('bisect_given_up');
  assert.equal(rest.length, 0);
  assert.equal(e!.text_plain, words('bisect_given_up').plain);
  assert.match(e!.text_tech, /lost, failed or could not run 3 times/);
});

test('one lost, one failed and one not-run job also stop at 3; lost and failed ones are offered again at once', (t) => {
  const w = world(); t.after(w.s.close);
  w.lose();
  w.attempt({ error: 'the runner broke' });
  w.attempt(NOT_RUN);
  assert.equal(w.take(), null);
  w.c.tick(60 * MIN);
  assert.equal(w.take(), null);
  assert.deepEqual(w.jobs().map((j) => j.state), ['lost', 'failed', 'done']);
  assert.equal(w.events('bisect_given_up').length, 1);
});

test('after the rest, a failed or lost try is followed at once by the next', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(NOT_RUN);
  w.c.tick(30 * MIN);
  w.attempt({ error: 'the runner broke' });
  assert.ok(w.take());
  assert.equal(w.jobs().length, 3);
});

test('a second try that finds the culprit ends the search', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(NOT_RUN);
  w.c.tick(30 * MIN);
  w.attempt(ran(['culprit_found', 'reverted'], { culprit: 'N-2', revert_sha: REVERT }));
  assert.equal(one<{ stage: string }>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'")!.stage, 'ready');
  w.c.tick(24 * 60 * MIN);
  assert.equal(w.take(), null);
  assert.equal(w.jobs().length, 2);
  assert.equal(w.events('bisect_given_up').length, 0);
});

test('a new red commit starts again from zero, without waiting for the rest of the last one', (t) => {
  const w = world(); t.after(w.s.close);
  w.attempt(NOT_RUN);
  w.c.tick(30 * MIN);
  w.attempt(NOT_RUN);
  w.c.tick(30 * MIN);
  w.attempt(NOT_RUN);
  assert.equal(w.take(), null);

  w.redRun('b2', RED_NEXT, RED, w.c.now);
  w.attempt(NOT_RUN);
  w.c.tick(30 * MIN);
  w.attempt(NOT_RUN);
  w.c.tick(30 * MIN);
  w.attempt(NOT_RUN);
  assert.equal(w.take(), null);
  assert.equal(w.jobs().length, 6);
  assert.equal(w.events('bisect_given_up').length, 2);
});
