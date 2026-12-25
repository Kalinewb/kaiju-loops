// The owner is told why planning from the goals waits: 3 tasks that could not be sorted, or an answer that could not be
// used. Given up for real: refused answers and failures of the computer through the claim and the finish.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, FinishRequest, RolePayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
/** Longer than the 5 minutes after a failure of the computer. */
const REST = 5 * 60_000;
const TRIAGE_ANSWER = { decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.', checks: [], files: ['web/src/battery.tsx'] };
const REFUSED: FinishRequest = { result: { outcome: 'ok', answer: TRIAGE_ANSWER } };
const NEVER: FinishRequest = { result: { outcome: 'ok', answer: { ...TRIAGE_ANSWER, decision: 'never' } } };
const FAILED: FinishRequest = { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } };
const BROKEN: FinishRequest = { error: 'the machine fell over' };

/** A running loop with a working product manager, one open goal, and N-2 to N-5 in triage beside the merged N-1. */
async function world(t: TestContext, tasks = 4) {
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
  for (let n = 2; n < 2 + tasks; n++) {
    addTask(s.db, `N-${n}`, n, { stage: 'triage', title: `Task ${n}`, checks: [], files: [] });
    c.tick(10);
  }
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  /** Claims the triage job of `id`, finishes it with `body` and rests. */
  const round = (body: FinishRequest, id: string) => {
    const job = claim();
    assert.equal(sorting(job), id);
    finish(job!, body);
    c.tick(REST);
  };
  const giveUp = (id: string, body: FinishRequest = REFUSED) => { for (let i = 0; i < 3; i++) round(body, id); };
  const events = (code = 'pm_goals_unsorted') => all<any>(s.db, 'SELECT * FROM events WHERE text_code=? ORDER BY at, rowid', code);
  return { ...s, c, ctx, claim, finish, round, giveUp, events };
}
type W = Awaited<ReturnType<typeof world>>;

const sorting = (job: ClaimedJob | null) => (job?.payload as RolePayload | undefined)?.task?.id;
const roleOf = (job: ClaimedJob | null) => (job?.payload as { role_name?: string } | undefined)?.role_name;

test('the third given-up task writes one event in both wordings and tells the open screens; the first two write none', async (t) => {
  const w = await world(t);
  w.giveUp('N-2');
  w.giveUp('N-3');
  assert.equal(w.events().length, 0);
  w.round(REFUSED, 'N-4');
  w.round(REFUSED, 'N-4');
  assert.equal(w.events().length, 0, 'not before it is given up on');
  w.ctx.seen.length = 0;
  w.round(REFUSED, 'N-4');

  const [event, ...more] = w.events();
  assert.equal(more.length, 0);
  assert.deepEqual([event.project_id, event.task_id, event.actor_kind, event.kind], ['p1', null, 'system', 'moved']);
  assert.match(event.text_tech, /given up on 3 task/);
  assert.equal(event.text_plain, 'Planning from your goals waits, because 3 tasks could not be sorted. On one of them, press "Give a hint", or choose "Me" under "Assigned to" to keep it yourself, and the planning goes on.');
  assert.ok(w.ctx.seen.some((x) => x.topic === 'events'), 'the open screens are told');
});

test('claims and a fourth given-up task add none; after a hint, giving up on the task again writes a second one', async (t) => {
  const w = await world(t);
  for (const id of ['N-2', 'N-3', 'N-4']) w.giveUp(id);
  w.giveUp('N-5');
  assert.equal(w.claim(), null);
  w.c.tick(REST);
  assert.equal(w.claim(), null);
  assert.equal(w.events().length, 1);

  // With 4 given up, a hint leaves 3: giving up again makes 4, which says nothing.
  assert.equal((await w.call('POST', '/api/tasks/N-5/hint', { text: 'Show it beside the icon.' })).status, 200);
  w.giveUp('N-5');
  assert.equal(w.events().length, 1);

  w.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-5'").run();
  w.c.tick(REST);
  assert.equal((await w.call('POST', '/api/tasks/N-2/hint', { text: 'Show it beside the icon.' })).status, 200);
  w.giveUp('N-2');
  assert.equal(w.events().length, 2);
});

test('tasks given up on after failures of the computer count the same', async (t) => {
  for (const body of [FAILED, BROKEN]) {
    const w = await world(t, 3);
    for (const id of ['N-2', 'N-3', 'N-4']) w.giveUp(id, body);
    assert.equal(w.events().length, 1);
  }
});

const SILENT: [string, (w: W) => void][] = [
  ['no open goal', (w) => { w.db.prepare("UPDATE goals SET state='done'").run(); }],
  ['a product manager who only reads', (w) => { w.db.prepare("UPDATE people SET may='read'").run(); }],
  ['a product manager who runs only when asked', (w) => { w.db.prepare("UPDATE people SET runs='on_ask'").run(); }],
  ['a product manager who runs always', (w) => { w.db.prepare("UPDATE people SET runs='always'").run(); }],
  ['a sample project', (w) => { w.db.prepare("INSERT INTO settings (key, value) VALUES ('sample_data', ?)").run(JSON.stringify({ projects: ['p1'], machines: [], providers: [], live: 'p1' })); }],
  ['one of the 3 kept by the owner', (w) => { w.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-2'").run(); }],
  // Changed while the last job is under way: a resting product manager is handed no job.
  ['a resting product manager', (w) => { w.db.prepare('UPDATE people SET working=0').run(); }],
];

for (const [name, change] of SILENT) {
  test(`no event with ${name}`, async (t) => {
    const w = await world(t, 3);
    w.giveUp('N-2');
    w.giveUp('N-3');
    w.round(REFUSED, 'N-4');
    w.round(REFUSED, 'N-4');
    const job = w.claim();
    assert.equal(sorting(job), 'N-4');
    change(w);
    w.finish(job!, REFUSED);
    assert.equal(w.events().length, 0);
  });
}

const AGAIN = 'It is asked again when you change your goals or your plan, when a task is merged, or after a day.';
const UNUSABLE: [string, FinishRequest, RegExp][] = [
  ['a refused planning answer', { result: { outcome: 'ok', answer: { secret_of_the_model: 'x' } } }, /goals answer refused: /],
  ['a run with no usable answer', { result: { outcome: 'error', detail: `spawn /usr/bin/model failed ${'z'.repeat(600)}` } }, /no usable answer: spawn \/usr\/bin\/model failed/],
];

for (const [name, body, tech] of UNUSABLE) {
  test(`${name} writes one event that says when it is asked again, and the job keeps the reason`, async (t) => {
    const w = await world(t, 0);
    const job = w.claim();
    assert.equal(roleOf(job), 'goals');
    w.ctx.seen.length = 0;
    w.finish(job!, body);

    const [event, ...more] = w.events('pm_goals_refused');
    assert.equal(more.length, 0);
    assert.deepEqual([event.project_id, event.task_id, event.actor_kind, event.actor_id, event.kind], ['p1', null, 'person', 'pm1', 'moved']);
    assert.match(event.text_tech, tech);
    assert.ok(event.text_tech.length < 600);
    assert.equal(event.text_plain, words('pm_goals_refused').plain);
    assert.ok(event.text_plain.endsWith(AGAIN));
    assert.ok(w.ctx.seen.some((x) => x.topic === 'events'), 'the open screens are told');
    const result = JSON.parse(one<any>(w.db, 'SELECT result FROM jobs WHERE id=?', job!.id).result);
    assert.equal(result.tasks_made, 0);
    assert.deepEqual(result.refused, { code: 'pm_goals_refused', tech: event.text_tech });
  });
}

test('an empty but good answer keeps no reason and says that nothing new was found', async (t) => {
  const w = await world(t, 0);
  const job = w.claim();
  w.finish(job!, { result: { outcome: 'ok', answer: { new_tasks: [] } } });
  const result = JSON.parse(one<any>(w.db, 'SELECT result FROM jobs WHERE id=?', job!.id).result);
  assert.equal(result.tasks_made, 0);
  assert.equal('refused' in result, false);
  assert.equal(w.events('pm_goals_refused').length, 0);
  assert.match(w.events('pm_goals_none')[0].text_plain, /found nothing new/);
});

test('a triage job whose stored result is null does not stop a claim', async (t) => {
  // A failed job, and a finished one older than a refused answer: the rows the count of refused answers reads.
  const failed = await world(t, 1);
  failed.round(BROKEN, 'N-2');
  failed.db.prepare("UPDATE jobs SET result='null'").run();
  assert.equal(sorting(failed.claim()), 'N-2');

  const older = await world(t, 1);
  older.round(REFUSED, 'N-2');
  older.db.prepare("UPDATE jobs SET result='null'").run();
  older.db.prepare(`INSERT INTO jobs (id, kind, project_id, task_id, payload, state, result, created_at)
    SELECT 'later', kind, project_id, task_id, payload, state, '{"outcome":"ok","refused":{}}', created_at + 1 FROM jobs`).run();
  assert.equal(sorting(older.claim()), 'N-2');
});

test('the Now screen lists the event under the team\'s moves', async (t) => {
  const w = await world(t, 3);
  for (const id of ['N-2', 'N-3', 'N-4']) w.giveUp(id);
  const res = await w.call('GET', `/api/now?since=${w.c.now - REST}`);
  assert.equal(res.status, 200);
  assert.ok((res.json as { moves: { text: { plain: string } }[] }).moves.some((m) => m.text.plain.includes('3 tasks could not be sorted')));
});
