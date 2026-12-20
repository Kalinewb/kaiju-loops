// A task held as too big asks the owner what to do: build it anyway or drop it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { HOLDS_TASK, questionRoutes } from '../server/routes/questions.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const ANSWER = {
  decision: 'now', size: 'L', risk: 'low', priority: 'medium', priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx'],
};

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  seedProject(s.db, joinMachine(s.db).machine_id, { projectStage: 'development' });
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  c.tick(5000);
  const app = new Hono<Env>();
  createGuard(app, { db: s.db, auth: s.auth });
  questionRoutes(app, ctx);
  const token = await s.makeToken('operate', 'Phone');
  const call = async (path: string, body?: unknown) => {
    const res = await app.request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', authorization: `Bearer ${token}` },
      body: JSON.stringify(body ?? {}),
    }, { incoming: { socket: { remoteAddress: '192.168.1.5' } } });
    return { status: res.status, json: await res.json() as any };
  };
  const open = () => all<any>(s.db, "SELECT * FROM questions WHERE task_id='N-2' AND state='open'").map((r) => ({ ...r }));
  const task = () => ({ ...one<any>(s.db, "SELECT stage FROM tasks WHERE id='N-2'") });
  return { s, c, ctx, call, open, task };
}

test('a too-big task writes one question with both wordings and two choices, and tells the screens', async (t) => {
  const w = await world(t);
  const r = applyTriage(w.ctx, 'N-2', ANSWER);
  assert.ok(r.ok && r.stage === 'held');
  const [q, ...rest] = w.open();
  assert.equal(rest.length, 0);
  assert.equal(q.kind, 'question');
  assert.equal(q.project_id, 'p1');
  assert.equal(q.body_code, 'triage_too_big_question');
  assert.match(q.body_tech, /size L/);
  assert.match(q.body_tech, /limit of M/);
  assert.match(q.body_plain, /larger than this project takes in one go/);
  assert.match(q.body_plain, /set aside/);
  assert.match(q.blocks_text, /stands still/);
  for (const text of [q.body_plain, q.blocks_text]) assert.doesNotMatch(text, /N-2|\.ts|npm|\bL\b|\bM\b/);
  assert.deepEqual(JSON.parse(q.choices), [{ label: 'Build it anyway', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }]);
  assert.ok(w.ctx.seen.some((m) => JSON.stringify(m).includes('questions')));
});

test('"Build it anyway" makes the task ready with a waiting cause', async (t) => {
  const w = await world(t);
  applyTriage(w.ctx, 'N-2', ANSWER);
  const res = await w.call(`/api/questions/${w.open()[0].id}/answer`, { choice: 'Build it anyway' });
  assert.equal(res.status, 200);
  assert.equal(w.task().stage, 'ready');
  const wait = one<any>(w.s.db, "SELECT phase, cause_plain FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  assert.equal(wait.phase, 'waiting_start');
  assert.ok(wait.cause_plain);
  assert.equal(w.open().length, 0);
});

test('"Drop this task" drops it', async (t) => {
  const w = await world(t);
  applyTriage(w.ctx, 'N-2', ANSWER);
  const res = await w.call(`/api/questions/${w.open()[0].id}/answer`, { choice: 'Drop this task' });
  assert.equal(res.status, 200);
  assert.equal(w.task().stage, 'dropped');
});

test('it cannot be dismissed while the task is held', async (t) => {
  const w = await world(t);
  applyTriage(w.ctx, 'N-2', ANSWER);
  const res = await w.call(`/api/questions/${w.open()[0].id}/dismiss`);
  assert.equal(res.status, 409);
  assert.equal(res.json.error ?? res.json.message ?? JSON.stringify(res.json), HOLDS_TASK);
  assert.equal(w.open().length, 1);
  assert.equal(w.task().stage, 'held');
});

test('a second triage of the same task leaves one open question', async (t) => {
  const w = await world(t);
  applyTriage(w.ctx, 'N-2', ANSWER);
  const first = w.open()[0].id;
  w.s.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-2'").run();
  w.c.tick();
  const r = applyTriage(w.ctx, 'N-2', ANSWER);
  assert.ok(r.ok);
  const open = w.open();
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM questions WHERE id=?', first).state, 'dismissed');
});

test('no question for a task within the limit, a later answer or a refused answer', async (t) => {
  const w = await world(t);
  const before = () => all(w.s.db, 'SELECT * FROM questions').length;
  assert.ok(!applyTriage(w.ctx, 'N-2', { ...ANSWER, decision: 'bogus' }).ok);
  assert.equal(before(), 0);
  assert.ok(applyTriage(w.ctx, 'N-2', { ...ANSWER, size: 'S' }).ok);
  assert.equal(before(), 0);
  addTask(w.s.db, 'N-3', 3, { stage: 'triage', checks: [], files: [] });
  assert.ok(applyTriage(w.ctx, 'N-3', { ...ANSWER, decision: 'later' }).ok);
  assert.equal(before(), 0);
});
