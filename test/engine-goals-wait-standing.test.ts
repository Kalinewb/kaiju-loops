// While planning from the goals is held, the line under "Who is in this loop" says why, for as long as the hold lasts.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { GOALS_JOBS, goalsHeld } from '../server/engine/goals-job.ts';
import { finishWork } from '../server/engine/report.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const ENV: FinishRequest = { result: { outcome: 'env_failed', detail: 'the login is broken' } };
const UNUSABLE: FinishRequest = { result: { outcome: 'error', detail: 'the answer was cut off' } };
/** A triage answer that is refused, so that the task is given up on after 3 of them. */
const REFUSED_TRIAGE: FinishRequest = {
  result: { outcome: 'ok', answer: { decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.', checks: [], files: ['web/src/battery.tsx'] } },
};

type Text = { tech: string; plain: string };

/** A running Build loop with a working product manager, one open goal and `triage` tasks waiting to be sorted. */
async function world(t: TestContext, triage = 0) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, instructions, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'Make the battery easy to read',?)").run(c.now);
  for (let n = 2; n < 2 + triage; n++) {
    addTask(s.db, `N-${n}`, n, { stage: 'triage', title: `Task ${n}`, checks: [], files: [] });
    c.tick(10);
  }
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  /** Claims a job, finishes it with `body` and waits long enough for the next one. */
  const run = (body: FinishRequest) => {
    const job = claim();
    assert.ok(job, 'a job was handed out');
    c.tick(MINUTE);
    finishWork(ctx, m.machine_id, job.id, body);
    c.tick(10 * MINUTE);
  };
  const load = async (): Promise<Text[]> => {
    const r = await s.call('GET', '/api/projects/p1/people');
    assert.equal(r.status, 200);
    return r.json.load;
  };
  /** The line about held planning, which is the last one when there is one. */
  const held = async () => (await load()).filter((l) => l.tech.startsWith('planning from the ') || l.tech.startsWith('goals answer refused'));
  const stored = () => [all(s.db, 'SELECT * FROM events ORDER BY rowid'), all(s.db, 'SELECT * FROM jobs ORDER BY rowid')];
  return { ...s, c, claim, run, load, held, stored };
}
type W = Awaited<ReturnType<typeof world>>;

const giveUpThree = (w: W) => { for (let i = 0; i < 9; i++) w.run(REFUSED_TRIAGE); };
const failOften = (w: W) => { for (let i = 0; i < ENV_FAILED_CAP; i++) w.run(ENV); };
const refuse = (w: W) => w.run(UNUSABLE);

const CASES: { name: string; triage: number; hold: (w: W) => void; line: () => Text; end: (w: W) => Promise<void> | void }[] = [
  {
    name: 'three tasks that could not be sorted',
    triage: 3,
    hold: giveUpThree,
    line: () => words('pm_goals_unsorted', { n: 3 }),
    end: async (w) => { assert.equal((await w.call('POST', '/api/tasks/N-2/hint', { text: 'Show it beside the icon.' })).status, 200); },
  },
  {
    name: 'planning that failed several times',
    triage: 0,
    hold: failOften,
    line: () => words('pm_goals_failed', { n: ENV_FAILED_CAP, detail: 'the login is broken' }),
    end: (w) => {
      w.c.tick(MINUTE);
      w.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-1'").run(w.c.now);
    },
  },
  {
    name: 'an answer that could not be used',
    triage: 0,
    hold: refuse,
    line: () => words('pm_goals_refused', { detail: 'the product manager gave no usable answer: the answer was cut off' }),
    end: (w) => { w.db.prepare("UPDATE goals SET title='Make the battery easier to read'").run(); },
  },
];

for (const { name, triage, hold, line, end } of CASES) {
  test(`${name}: the last line says so until the hold ends`, async (t) => {
    const w = await world(t, triage);
    hold(w);
    const { tech, plain } = line();
    const lines = await w.load();
    assert.deepEqual(lines.at(-1), { tech, plain });
    assert.equal((await w.held()).length, 1);
    w.c.tick(5 * HOUR);
    assert.deepEqual((await w.load()).at(-1), { tech, plain });
    await end(w);
    assert.deepEqual(await w.held(), []);
  });

  test(`${name}: reading writes nothing`, async (t) => {
    const w = await world(t, triage);
    hold(w);
    const before = w.stored();
    await w.load();
    await w.load();
    assert.deepEqual(w.stored(), before);
  });

  test(`${name}: no line while the loop is paused or set up, or the product manager rests`, async (t) => {
    const w = await world(t, triage);
    hold(w);
    // A paused loop is stored as stopped, or stopping while its last work ends.
    for (const state of ['stopped', 'stopping', 'setting_up']) {
      w.db.prepare("UPDATE loops SET state=? WHERE job='build'").run(state);
      assert.deepEqual(await w.held(), [], state);
    }
    w.db.prepare("UPDATE loops SET state='running' WHERE job='build'").run();
    assert.equal((await w.held()).length, 1);
    w.db.prepare('UPDATE people SET working=0').run();
    assert.deepEqual(await w.held(), []);
  });
}

test('failed jobs give the reason the one-time event gave', async (t) => {
  const w = await world(t);
  for (let i = 0; i < ENV_FAILED_CAP; i++) w.run({ error: 'the computer fell over' });
  const [said, ...more] = all<{ text_tech: string; text_plain: string }>(w.db, "SELECT text_tech, text_plain FROM events WHERE text_code='pm_goals_failed'");
  assert.equal(more.length, 0);
  assert.match(said.text_tech, /the computer fell over/);
  assert.deepEqual(await w.held(), [{ tech: said.text_tech, plain: said.text_plain }]);
});

test('no line when planning is simply not due yet, or a planning job is queued or running', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.held(), [], 'due and not held');
  const job = w.claim();
  assert.ok(job);
  assert.deepEqual(await w.held(), [], 'running');
  w.db.prepare("UPDATE jobs SET state='queued'").run();
  assert.deepEqual(await w.held(), [], 'queued');

  // A queue that is not low: the schedule does not ask, although the last answer was refused.
  const full = await world(t);
  refuse(full);
  assert.equal((await full.held()).length, 1);
  for (let n = 2; n < 5; n++) addTask(full.db, `N-${n}`, n, { stage: 'ready' });
  assert.deepEqual(await full.held(), []);

  // An answer that found nothing new is no hold.
  const empty = await world(t);
  empty.run({ result: { outcome: 'ok', answer: { new_tasks: [] } } });
  assert.deepEqual(await empty.held(), []);
});

test('a hold is not named before the schedule would ask again, nor while its job is open', async (t) => {
  const w = await world(t);
  refuse(w);
  const made = one<{ created_at: number }>(w.db, `SELECT created_at FROM jobs WHERE ${GOALS_JOBS}`).created_at;
  assert.equal(goalsHeld(w.db, 'p1', made + 9 * MINUTE), null);
  assert.equal(goalsHeld(w.db, 'p1', made + 10 * MINUTE)?.code, 'pm_goals_refused');
  w.db.prepare("UPDATE jobs SET state='queued'").run();
  assert.equal(goalsHeld(w.db, 'p1', made + 10 * MINUTE), null);
});

test('of several causes the first is named: unsorted tasks, then failures', async (t) => {
  const w = await world(t);
  failOften(w);
  assert.equal(goalsHeld(w.db, 'p1', w.c.now)?.code, 'pm_goals_failed');
  for (let n = 2; n < 5; n++) addTask(w.db, `N-${n}`, n, { stage: 'triage', title: `Task ${n}`, checks: [], files: [] });
  giveUpThree(w);
  assert.equal(goalsHeld(w.db, 'p1', w.c.now)?.code, 'pm_goals_unsorted');
});
