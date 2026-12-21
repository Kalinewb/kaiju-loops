// After the third failure of the machine in a row the split stops, and the owner is asked once in Needs you:
// Try again or Drop this task. A held task is not on the board, so without the question it could not be seen or dropped.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { HOLDS_TASK, questionRoutes } from '../server/routes/questions.ts';
import type { ClaimedJob, FinishRequest, JobResult, RolePayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

/** A running loop with a product manager person and one task, N-1, whose three tries are used up: it waits for its split. */
async function world(t: TestContext) {
  const s = setup(); t.after(s.close); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { maxAttempts: 3, engineersMax: 3, files: ['server/*', 'web/*'] });
  s.db.prepare("UPDATE tasks SET priority='high', title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',1)").run();
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, body: FinishRequest | JobResult) => finishWork(ctx, m.machine_id, job.id, ('result' in body || 'error' in body ? body : { result: body }) as FinishRequest);
  const task = (id = 'N-1') => one<any>(s.db, 'SELECT * FROM tasks WHERE id=?', id);
  const openPhase = (id = 'N-1') => all<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const roleJobs = (id = 'N-1') => all<any>(s.db, "SELECT * FROM jobs WHERE kind='role' AND task_id=? ORDER BY created_at, rowid", id);
  const questions = () => all<any>(s.db, 'SELECT * FROM questions');
  for (let i = 0; i < 3; i++) {
    finish(must(claim()), BUILD_OK);
    finish(must(claim()), CHECKS_FAILED);
  }
  assert.equal(task().stage, 'held');
  assert.equal(openPhase()[0].cause_code, 'split_waiting');
  /** Claims the split job of N-1 and finishes it with `body`. */
  const round = (body: FinishRequest) => {
    const job = must(claim());
    assert.equal(job.payload.kind, 'role'); assert.equal((job.payload as RolePayload).role_name, 'split');
    assert.equal((job.payload as RolePayload).task.id, 'N-1');
    finish(job, body);
    return job;
  };
  const app = new Hono<Env>();
  createGuard(app, { db: s.db, auth: s.auth });
  questionRoutes(app, ctx);
  const token = await s.makeToken('operate', 'Phone');
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', authorization: `Bearer ${token}` },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    }, { incoming: { socket: { remoteAddress: '192.168.1.5' } } });
    return { status: res.status, json: await res.json() as any };
  };
  return { s, c, ctx, m, claim, finish, task, openPhase, roleJobs, questions, round, call };
}


const REST = 5 * 60_000;
const ENV: FinishRequest = { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };
const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };

async function stopped(t: TestContext) {
  const w = await world(t);
  w.round(ENV); w.c.tick(REST); w.round({ error: 'The disk is full.' }); w.c.tick(REST); w.round(ENV);
  return w;
}

test('after three failures of the machine there is one open question, and the task stays held', async (t) => {
  const w = await stopped(t);
  const qs = w.questions();
  assert.equal(qs.length, 1);
  const q = qs[0];
  assert.equal(q.state, 'open');
  assert.equal(q.task_id, 'N-1');
  assert.equal(q.body_code, 'split_machine_stopped');
  assert.match(q.body_plain, /could not run on the computer 3 times in a row/);
  assert.ok(q.body_tech.length > 0 && q.body_tech !== q.body_plain);
  assert.deepEqual(JSON.parse(q.choices), [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }]);
  assert.equal(w.task().stage, 'held');
  assert.equal(w.openPhase()[0].cause_code, 'split_machine_stopped');
  const events = all<any>(w.s.db, "SELECT * FROM events WHERE kind='question' AND task_id='N-1'");
  assert.equal(events.length, 1);
  assert.equal(events[0].text_code, 'split_machine_stopped');
  const topics = JSON.stringify(w.ctx.seen);
  for (const topic of ['tasks', 'events', 'questions']) assert.ok(topics.includes(topic), topic);
});

test('the question is listed, and cannot be dismissed while the task is on hold', async (t) => {
  const w = await stopped(t);
  const listed = await w.call('GET', '/api/questions');
  assert.equal(listed.status, 200);
  assert.equal(listed.json.questions.length, 1);
  assert.equal(listed.json.questions[0].taskId, 'N-1');
  assert.equal(listed.json.questions[0].canDismiss, false);
  const id = w.questions()[0].id;
  const r = await w.call('POST', `/api/questions/${id}/dismiss`);
  assert.equal(r.status, 409);
  assert.equal(r.json.error ?? r.json.message ?? JSON.stringify(r.json), HOLDS_TASK);
  assert.equal(w.questions()[0].state, 'open');
  assert.equal(w.task().stage, 'held');
});

test('Try again puts the task back in the queue', async (t) => {
  const w = await stopped(t);
  const r = await w.call('POST', `/api/questions/${w.questions()[0].id}/answer`, { choice: 'Try again' });
  assert.equal(r.status, 200);
  assert.equal(w.task().stage, 'ready');
  assert.equal(w.openPhase()[0].phase, 'waiting_start');
  assert.equal(w.questions()[0].state, 'answered');
});

test('Drop this task drops the task', async (t) => {
  const w = await stopped(t);
  const r = await w.call('POST', `/api/questions/${w.questions()[0].id}/answer`, { choice: 'Drop this task' });
  assert.equal(r.status, 200);
  assert.equal(w.task().stage, 'dropped');
  assert.equal(w.questions()[0].state, 'answered');
});

test('later ticks and claims write no second question', async (t) => {
  const w = await stopped(t);
  for (let i = 0; i < 3; i++) {
    w.c.tick(24 * 60 * 60_000);
    expireLeases(w.ctx);
    assert.equal(w.claim(), null);
    assert.equal(w.questions().length, 1, `after tick ${i + 4}`);
  }
  assert.equal(all(w.s.db, "SELECT 1 FROM events WHERE kind='question'").length, 1);
  assert.equal(w.roleJobs().length, 3);
});
