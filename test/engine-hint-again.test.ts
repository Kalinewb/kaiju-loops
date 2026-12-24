// The same hint sent again on a task the product manager had stopped asking about starts triage again. The server's clock
// is the clock the jobs are made with, and it is moved past each rest, so what happens over time is exact.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import { gaveUp } from '../server/engine/triage.ts';
import type { FinishRequest, RolePayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
/** Longer than the 5 minutes after a failure of the machine. */
const REST = 5 * MINUTE;
const HINT = 'Show it as a percentage.';
const ENV: FinishRequest = { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } };
/** An answer the product manager may not give: "now" with nothing to test it by. */
const REFUSED: FinishRequest = {
  result: { outcome: 'ok', answer: { decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.', checks: [], files: ['web/src/battery.tsx'] } },
};

/** A signed-in owner, and a running loop on one machine with one task in triage (N-2) and nothing else to hand out. */
async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', body: 'The bar should show the battery.', checks: [], files: [] });
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  /** Three triage runs that all end the same way, with the rest after each. */
  const stop = (body: FinishRequest) => {
    for (let n = 0; n < 3; n++) {
      const job = claim(); assert.ok(job, `triage run ${n + 1} was handed out`);
      finishWork(ctx, m.machine_id, job.id, body);
      c.tick(REST);
    }
    assert.equal(claim(), null, 'stopped');
    assert.ok(gaveUp(s.db, 'N-2'));
  };
  const hint = async (text = HINT, id = 'N-2') => {
    const r = await s.call('POST', `/api/tasks/${id}/hint`, { text });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    c.tick(1000);
    return r;
  };
  const updated = (id = 'N-2') => one<{ updated_at: number }>(s.db, 'SELECT updated_at FROM tasks WHERE id=?', id).updated_at;
  const lines = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  const told = () => s.hub.since(0)!.filter((e) => (e.message as { topic?: string }).topic === 'tasks').length;
  const unshaped = async () => ((await s.call('GET', '/api/now?since=0')).json.unshaped ?? []).map((u: { id: string }) => u.id) as string[];
  return { ...s, c, m, claim, stop, hint, updated, lines, told, unshaped };
}

const answers = (json: { note: unknown }, code: 'hint_again' | 'hint_same' | 'hint_same_sample' | 'hint_saved') =>
  assert.deepEqual(json.note, words(code));

for (const [name, failure] of [['failures of the computer', ENV], ['refused answers', REFUSED]] as const) {
  test(`after three ${name}, the same hint again starts the product manager again`, async (t) => {
    const w = await world(t);
    w.stop(failure);
    answers((await w.hint()).json, 'hint_saved');
    w.stop(failure); // the new hint let it try, and it stopped again
    assert.deepEqual(await w.unshaped(), ['N-2']);

    const [lines, told, at] = [w.lines(), w.told(), w.c.now];
    const r = await w.hint(`  ${HINT} `);
    answers(r.json, 'hint_again');
    assert.equal(r.json.changeId, null);
    assert.equal(r.headers.get('x-change-id'), null);
    assert.equal(w.updated(), at);
    assert.equal(w.lines(), lines, 'nothing to undo');
    assert.equal(w.told(), told + 1);
    assert.deepEqual(await w.unshaped(), []);

    w.c.tick(REST);
    const job = w.claim(); assert.ok(job, 'a triage job is handed out');
    const payload = job.payload as RolePayload;
    assert.equal(payload.task?.id, 'N-2');
    assert.ok(payload.prompt.includes(HINT));
  });
}

test('the short rest after a failure of the computer still holds', async (t) => {
  const w = await world(t);
  await w.hint();
  w.stop(ENV);
  // As if sent right after the third failure.
  w.c.now -= REST - 1000;
  answers((await w.hint()).json, 'hint_again');
  assert.equal(w.claim(), null);
  w.c.tick(REST);
  assert.ok(w.claim());
});

test('the same hint on a task that has not stopped, is kept by the owner, is ready or is held changes nothing', async (t) => {
  const w = await world(t);
  await w.hint();
  const same = async (what: string) => {
    const [at, lines, told] = [w.updated(), w.lines(), w.told()];
    const r = await w.hint();
    answers(r.json, 'hint_same');
    assert.equal(r.json.changeId, null, what);
    assert.equal(w.updated(), at, what);
    assert.equal(w.lines(), lines, what);
    assert.equal(w.told(), told, what);
  };
  await same('not stopped');
  w.stop(ENV);
  w.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-2'").run();
  await same('kept by the owner');
  w.db.prepare("UPDATE tasks SET assignee_owner=0, stage='ready', checks=? WHERE id='N-2'").run(JSON.stringify([{ cmd: 'test -f built.txt', expect: 'exit0' }]));
  await same('ready');
  w.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-2'").run();
  await same('held');
});

test('a sample project that stands still answers as before, stopped or not', async (t) => {
  const w = await world(t);
  addSampleProjects(w.db, w.c.now);
  addSampleBoard(w.db, w.c.now);
  const { id } = one<{ id: string }>(w.db, "SELECT id FROM tasks WHERE project_id='sample-northwind-shop' AND stage='ready' ORDER BY id LIMIT 1");
  await w.hint(HINT, id);
  w.db.prepare("UPDATE tasks SET stage='triage', assignee_owner=0 WHERE id=?").run(id);
  for (let n = 0; n < 3; n++) {
    w.db.prepare(`INSERT INTO jobs (id, kind, project_id, task_id, state, payload, result, created_at, ended_at)
      SELECT ?, 'role', project_id, id, 'failed', '{"role_name":"pm"}', NULL, ?, ? FROM tasks WHERE id=?`).run(`failed-${n}`, w.c.tick(), w.c.now, id);
  }
  assert.ok(gaveUp(w.db, id));
  const at = w.updated(id);
  answers((await w.hint(HINT, id)).json, 'hint_same_sample');
  assert.equal(w.updated(id), at);
});

test('a new text on a stopped task is still saved, with its Undo', async (t) => {
  const w = await world(t);
  await w.hint();
  w.stop(ENV);
  const r = await w.hint('Show it as a bar.');
  answers(r.json, 'hint_saved');
  assert.ok(r.json.changeId);
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.equal((await w.call('POST', `/api/undo/${r.json.changeId}`)).status, 200);
  assert.equal(one<{ hint: string }>(w.db, "SELECT hint FROM tasks WHERE id='N-2'").hint, HINT);
});
