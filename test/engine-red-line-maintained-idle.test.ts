// The red line of a Maintained project says that Critical tasks and repairs start only while a loop that takes tasks is
// running, and the story says that the search goes on as soon as the loop is started again, also during a full test run.
// Now is read through the real route. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, redMainWords, startBatch } from '../server/engine/batch.ts';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { finishWork } from '../server/engine/report.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const RED = 'a'.repeat(40);

const NOT_RUN: FinishRequest = { result: { outcome: 'not_run', detail: 'The repository could not be reached.' } };
const FLAKY: FinishRequest = { result: { outcome: 'done', culprit: null, revert_sha: null, suspects: [], outcomes: [{ code: 'flaky', tech: 'flaky' }] } };

const RUNNING = 'New tasks wait, except Critical ones and repairs. Changes already being built can still be merged.';
const IDLE = 'Nothing new is started while the loop is not running. When it runs, only Critical tasks and repairs start. Changes already being built can still be merged.';
const RUNNING_TECH = 'new tasks wait except Critical and repair tasks · changes already being built may merge';
const IDLE_TECH = 'only Critical and repair tasks start once a loop runs · changes already being built may merge · no loop that takes tasks is running';

const LOOKED = { plain: 'The change that broke it is looked for, and taken out when it can be found.', tech: 'the culprit is reverted if it can be found' };

const STOP = "UPDATE loops SET state='stopped'";
const START = "UPDATE loops SET state='running'";

/** A Maintained project on a running loop with a red run on RED, which names `cmd` as failing. */
async function world(t: { after: (f: () => void) => void }, cmd = 'npm test') {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const run = (sql: string) => assert.ok(s.db.prepare(sql).run().changes, sql);
  applyBatchResult(s.db, startBatch(s.db, 'p1', RED, c.now)!, { result: 'red', failures: [{ cmd, exit: 1 }] }, c.now);
  const take = () => takeBisect(ctx, new Outbox(), { id: m.machine_id });
  const finish = (req: FinishRequest) => {
    const job = take();
    assert.ok(job, 'a bisect job is made');
    assert.deepEqual(finishWork(ctx, m.machine_id, job.id, req), { ok: true, ignored: false });
  };
  const line = async () => {
    const r = await s.call('GET', `/api/now?since=${T0}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const [only] = (r.json as NowAnswer).red;
    assert.ok(only);
    return only.status;
  };
  const story = () => all<{ text_plain: string }>(s.db, "SELECT text_plain FROM events WHERE text_code IN ('bisect_again','bisect_waits') ORDER BY rowid").map((e) => e.text_plain);
  const runs = () => all<{ n: number }>(s.db, 'SELECT count(*) AS n FROM batches')[0]!.n;
  return { s, c, run, take, finish, line, story, runs };
}

type World = Awaited<ReturnType<typeof world>>;

/** The whole line, word for word, with the sentence about the search last. */
async function assertLine(w: World, idle: boolean, search: { plain: string; tech: string }) {
  const status = await w.line();
  const { code, ...recorded } = redMainWords(w.s.db, 'p1')!;
  assert.equal(code, 'red_main_maintained');
  assert.deepEqual(status, recorded);
  const start = status.plain.indexOf('. ') + 2;
  assert.match(status.plain.slice(0, start), /: the tests fail on its main line( since \d\d:\d\d)?\. $/);
  assert.equal(status.plain.slice(start), `${idle ? IDLE : RUNNING} ${search.plain}`);
  assert.ok(status.tech.endsWith(` · ${idle ? IDLE_TECH : RUNNING_TECH} · ${search.tech}`), status.tech);
  assert.match(status.tech, /^main line red.* · 1 check\(s\) fail: /);
}

test('with the loop running the line is as before', async (t) => {
  const w = await world(t);
  await assertLine(w, false, LOOKED);
});

const STANDINGS: [string, string | undefined, (w: World) => void, { plain: string; tech: string }][] = [
  ['stopped', undefined, () => {}, { plain: 'The change that broke it is not looked for while the loop is stopped.', tech: 'no bisect while no loop that takes tasks is running' }],
  ['a search is running', undefined, (w) => { assert.ok(w.take()); }, LOOKED],
  ['given up', undefined, (w) => { for (let i = 0; i < 3; i++) { w.finish(NOT_RUN); w.c.tick(31 * MIN); } },
    { plain: 'VibMngr could not find the change that broke it and has stopped looking.', tech: 'bisect given up after 3 searches without an answer' }],
  ['no test command', ' ', () => {}, { plain: 'VibMngr cannot look for the change that broke it, because it knows no test command to run.', tech: 'no bisect: no test command is known' }],
  ['ended', undefined, (w) => { w.finish(FLAKY); }, { plain: 'The search for the change that broke it has ended. The project\'s history says what it found.', tech: 'bisect ended with an answer' }],
];

for (const [name, cmd, arrange, search] of STANDINGS) {
  test(`with the loop stopped the line does not say that Critical tasks run now: ${name}`, async (t) => {
    const w = await world(t, cmd);
    arrange(w);
    w.run(STOP);
    await assertLine(w, true, search);
  });
}

test('the found but unfinished search keeps its sentence last', () => {
  const { plain, tech } = words('red_main_maintained', { search: 'given_up_found', idle: true });
  assert.ok(plain.endsWith('but could not finish taking it back out in three tries, and has stopped trying.'), plain);
  assert.match(tech, / · no loop that takes tasks is running · bisect given up after 3 searches: a culprit was found/);
});

test('an added checking loop does not count: the line is the one for a loop that does not run', async (t) => {
  const w = await world(t);
  w.run(STOP);
  w.s.db.prepare("INSERT INTO loops (id, project_id, job, state, sort) VALUES ('check-loop', 'p1', 'check', 'running', 1)").run();
  const status = await w.line();
  assert.ok(status.plain.includes(IDLE), status.plain);
  assert.ok(status.tech.includes(IDLE_TECH), status.tech);
});

test('starting the loop gives the line of a running loop again, with no new test run', async (t) => {
  const w = await world(t);
  const before = await w.line();
  const runs = w.runs();
  w.run(STOP);
  assert.notDeepEqual(await w.line(), before);
  w.run(START);
  assert.deepEqual(await w.line(), before);
  assert.equal(w.runs(), runs);
});

/** A search without an answer, its next time promised, and then a full test run that is going. */
async function promisedWhileTesting(t: { after: (f: () => void) => void }) {
  const w = await world(t);
  const ended = w.c.now;
  w.finish(NOT_RUN);
  assert.equal(w.take(), null);
  assert.equal(w.story().length, 1);
  assert.ok(startBatch(w.s.db, 'p1', 'b'.repeat(40), w.c.now));
  /** Calls takeBisect a minute apart, up to just before the promised time: no job and no further line. */
  const quiet = () => {
    const before = w.story();
    while (w.c.now + MIN < ended + 30 * MIN) { w.c.tick(MIN); assert.equal(w.take(), null); }
    assert.deepEqual(w.story(), before);
  };
  return { ...w, ended, quiet };
}

test('a stop and a start before the promised time, during a full test run: the story says at once that it goes on, once', async (t) => {
  const w = await promisedWhileTesting(t);
  const testing = words('bisect_waits', { why: 'testing' }).plain;
  const stopped = words('bisect_waits', { why: 'stopped' }).plain;
  for (let round = 0; round < 2; round++) {
    const before = w.story().length;
    w.c.tick(MIN);
    w.run(STOP);
    assert.equal(w.take(), null);
    w.run(START);
    assert.equal(w.take(), null);
    assert.deepEqual(w.story().slice(before), [stopped, testing]);
    assert.equal(w.take(), null);
    assert.equal(w.story().length, before + 2);
  }
  w.quiet();
  w.c.now = w.ended + 30 * MIN;
  assert.equal(w.take(), null);
  assert.equal(w.story().at(-1), testing);
  assert.equal(w.story().length, 5);
});

test('without a stop, nothing is said before the promised time', async (t) => {
  const w = await promisedWhileTesting(t);
  w.quiet();
});
