// The red line of a Maintained project says that the breaking change is looked for only while that is true, and the
// story says why a search waits each time the reason changes. Searches are handed out by takeBisect and ended through
// the real finish path; Now is read through the real route. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, redMainWords, startBatch } from '../server/engine/batch.ts';
import { bisectStanding, takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { finishWork } from '../server/engine/report.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { FinishRequest, ProjectStage } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const [GREEN, RED] = ['0', 'a'].map((ch) => ch.repeat(40)) as [string, string];

const NOT_RUN: FinishRequest = { result: { outcome: 'not_run', detail: 'The project\'s repository could not be reached, so nothing was looked at.' } };
const FLAKY: FinishRequest = { result: { outcome: 'done', culprit: null, revert_sha: null, suspects: [], outcomes: [{ code: 'flaky', tech: 'flaky' }] } };

const LOOKED = 'The change that broke it is looked for, and taken out when it can be found.';
const SENTENCE = {
  stopped: 'The change that broke it is not looked for while the loop is stopped.',
  given_up: 'VibMngr could not find the change that broke it and has stopped looking.',
  no_command: 'VibMngr cannot look for the change that broke it, because it knows no test command to run.',
  ended: 'The search for the change that broke it has ended. The project\'s history says what it found.',
};
const TECH = { stopped: /no loop that takes tasks is running/, given_up: /given up after 3 searches/, no_command: /no test command is known/, ended: /ended with an answer/ };

const STOP = "UPDATE loops SET state='stopped'";
const START = "UPDATE loops SET state='running'";
const DEVELOP = "UPDATE projects SET stage='development' WHERE id='p1'";
const MAINTAIN = "UPDATE projects SET stage='maintained' WHERE id='p1'";

/** A project on a running loop with a red run on RED, which names `cmd` as failing. */
async function world(t: { after: (f: () => void) => void }, { stage = 'maintained' as ProjectStage, cmd = 'npm test' } = {}) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: stage });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=? WHERE id='N-2'").run(T0 - 1000, RED);
  const run = (sql: string) => assert.ok(s.db.prepare(sql).run().changes, sql);
  const red = () => applyBatchResult(s.db, startBatch(s.db, 'p1', RED, c.now)!, { result: 'red', failures: [{ cmd, exit: 1 }] }, c.now);
  red();
  const take = () => takeBisect(ctx, new Outbox(), { id: m.machine_id });
  const next = () => { const job = take(); assert.ok(job, 'a bisect job is made'); return job; };
  const finish = (id: string, req: FinishRequest) => assert.deepEqual(finishWork(ctx, m.machine_id, id, req), { ok: true, ignored: false });
  const line = async () => {
    const r = await s.call('GET', `/api/now?since=${T0}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const [only] = (r.json as NowAnswer).red;
    assert.ok(only);
    return only;
  };
  const waits = () => all<{ text_tech: string; text_plain: string; data: string }>(s.db, "SELECT text_tech, text_plain, data FROM events WHERE text_code='bisect_waits' ORDER BY rowid");
  const codes = () => all<{ text_code: string }>(s.db, "SELECT text_code FROM events WHERE text_code LIKE 'bisect%' ORDER BY rowid").map((e) => e.text_code);
  const count = () => all<{ n: number }>(s.db, 'SELECT total_changes() AS n')[0]!.n;
  /** Calls takeBisect 20 times, a minute apart: no job, and no further line. */
  const quiet = () => {
    const before = codes();
    for (let i = 0; i < 20; i++) { c.tick(MIN); assert.equal(take(), null); }
    assert.deepEqual(codes(), before);
  };
  return { s, c, red, run, take, next, finish, line, waits, codes, count, quiet, standing: () => bisectStanding(s.db, 'p1') };
}

type World = Awaited<ReturnType<typeof world>>;

async function assertLookedFor(w: World) {
  assert.equal(w.standing(), 'on');
  const { status, why } = await w.line();
  assert.ok(status.plain.endsWith(LOOKED), status.plain);
  assert.ok(why.plain.endsWith(LOOKED), why.plain);
  assert.match(status.tech, / · the culprit is reverted if it can be found$/);
  assert.match(why.tech, / · no open repair task$/);
}

async function assertSays(w: World, state: keyof typeof SENTENCE) {
  assert.equal(w.standing(), state);
  const { status, why } = await w.line();
  const recorded = redMainWords(w.s.db, 'p1')!;
  for (const text of [status, why, recorded]) {
    assert.ok(text.plain.endsWith(SENTENCE[state]), text.plain);
    assert.match(text.tech, TECH[state]);
    assert.doesNotMatch(text.plain, /is looked for,/);
    assert.doesNotMatch(text.tech, /culprit is reverted/);
  }
}

test('before, during and between searches the line and its Why say that it is looked for', async (t) => {
  const w = await world(t);
  await assertLookedFor(w);
  const job = w.next();
  await assertLookedFor(w);
  w.finish(job.id, NOT_RUN);
  await assertLookedFor(w);
  assert.equal(w.take(), null);
  await assertLookedFor(w);
});

test('a search still running when the loop is stopped is still said to be looking', async (t) => {
  const w = await world(t);
  w.next();
  w.run(STOP);
  await assertLookedFor(w);
});

test('with the loop stopped both texts say so, and after the start they are as before, with no new test run', async (t) => {
  const w = await world(t);
  w.run(STOP);
  await assertSays(w, 'stopped');
  w.run(START);
  await assertLookedFor(w);
});

test('after 3 searches without an answer both texts say that VibMngr has stopped looking', async (t) => {
  const w = await world(t);
  for (let i = 0; i < 3; i++) { w.finish(w.next().id, NOT_RUN); w.c.tick(31 * MIN); }
  await assertSays(w, 'given_up');
  assert.equal(w.take(), null);
  await assertSays(w, 'given_up');
  w.run(STOP);
  await assertSays(w, 'given_up');
});

test('with no test command both texts say that it cannot be looked for', async (t) => {
  const w = await world(t, { cmd: ' ' });
  await assertSays(w, 'no_command');
  w.run(STOP);
  await assertSays(w, 'no_command');
});

test('after a search that gave an answer both texts say that the search has ended', async (t) => {
  const w = await world(t);
  w.finish(w.next().id, FLAKY);
  await assertSays(w, 'ended');
  w.run(STOP);
  await assertSays(w, 'ended');
});

test('stopped and then moved to In development: one line for each reason, and no more', async (t) => {
  const w = await world(t);
  w.finish(w.next().id, NOT_RUN);
  assert.equal(w.take(), null);
  w.run(STOP);
  assert.equal(w.take(), null);
  w.run(DEVELOP);
  assert.equal(w.take(), null);
  assert.deepEqual(w.waits().map((e) => e.text_plain), [words('bisect_waits', { why: 'stopped' }).plain, words('bisect_waits', { why: 'stage' }).plain]);
  for (const e of w.waits()) assert.deepEqual(Object.keys(JSON.parse(e.data)), ['after_job']);
  w.quiet();
  w.run(MAINTAIN);
  assert.equal(w.take(), null);
  assert.equal(w.waits().length, 3, 'the reason changed back');
  w.quiet();
});

test('a promised time that passes during a full test run is said once, and not before it', async (t) => {
  const w = await world(t);
  const ended = w.c.now;
  w.finish(w.next().id, NOT_RUN);
  assert.equal(w.take(), null);
  assert.ok(startBatch(w.s.db, 'p1', 'b'.repeat(40), w.c.now));
  w.c.now = ended + 30 * MIN - 1;
  assert.equal(w.take(), null);
  assert.deepEqual(w.codes(), ['bisect_again']);
  w.c.now = ended + 30 * MIN;
  assert.equal(w.take(), null);
  assert.deepEqual(w.codes(), ['bisect_again', 'bisect_waits']);
  const [line] = w.waits();
  assert.equal(line!.text_plain, 'The main line is still red. VibMngr looks for the change that broke it after the full test run that is going now.');
  assert.equal(line!.text_tech, 'red main line: no bisect job is made while a full test run is going');
  assert.deepEqual(Object.keys(JSON.parse(line!.data)), ['after_job']);
  w.quiet();
  w.run(STOP);
  assert.equal(w.take(), null);
  assert.equal(w.waits().at(-1)!.text_plain, words('bisect_waits', { why: 'stopped' }).plain);
  w.run(START);
  assert.equal(w.take(), null);
  assert.equal(w.waits().at(-1)!.text_plain, words('bisect_waits', { why: 'testing' }).plain);
  w.quiet();
  w.run("UPDATE batches SET ended_at=started_at WHERE ended_at IS NULL");
  w.next();
  assert.equal(w.codes().at(-1), 'bisect_looking');
});

test('with no promise, a full test run leads to no line', async (t) => {
  const w = await world(t);
  assert.ok(startBatch(w.s.db, 'p1', 'b'.repeat(40), w.c.now));
  w.quiet();
  assert.deepEqual(w.codes(), []);
});

test('an open repair task is still named under Why', async (t) => {
  const w = await world(t);
  addTask(w.s.db, 'N-3', 3, { stage: 'ready' });
  w.run("UPDATE tasks SET kind='repair', title='Mend it' WHERE id='N-3'");
  w.run(STOP);
  const { why } = await w.line();
  assert.match(why.plain, /The task "Mend it" is there to repair it\.$/);
  assert.match(why.tech, / · repair N-3$/);
});

test('a project in development says what it says without a search', async (t) => {
  const w = await world(t, { stage: 'development' });
  w.run("UPDATE tasks SET stage='dropped' WHERE kind='repair'");
  w.run(STOP);
  const { status, why } = await w.line();
  assert.match(status.plain, /no repair is being built yet\.$/);
  assert.match(why.plain, /There is no task to repair it yet\.$/);
  assert.match(why.tech, / · no open repair task$/);
});

test('reading Now writes nothing', async (t) => {
  const w = await world(t);
  w.finish(w.next().id, NOT_RUN);
  assert.equal(w.take(), null);
  w.run(STOP);
  const before = w.count();
  await w.line();
  assert.equal(w.count(), before);
});
