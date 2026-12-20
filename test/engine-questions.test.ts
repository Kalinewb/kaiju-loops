// Needs you, on the server: the open questions, answering and dismissing them, what an answer does to a held task, and
// that Undo puts both back. The questions come from the engine itself, on an app built here (the server does not
// register these routes yet).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { undo, UNDO_CHANGED_SINCE } from '../server/changes.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import {
  ALREADY_ANSWERED, ALREADY_DISMISSED, HOLDS_TASK, NO_CHOICE, NOT_THERE, WRONG_CHOICE, questionRoutes,
} from '../server/routes/questions.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const app = new Hono<Env>();
  createGuard(app, { db: s.db, auth: s.auth });
  questionRoutes(app, ctx);
  const token = await s.makeToken('operate', 'Phone');
  const call = async (method: string, path: string, body?: unknown, auth: string = token) => {
    const res = await app.request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, { incoming: { socket: { remoteAddress: '192.168.1.5' } } });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  /** The engineer picks up the task and asks the owner something, which holds it. Returns the question's id. */
  const ask = (question = 'Which repository?') => {
    const job = claim()!;
    c.tick();
    finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'needs_you', files_changed: [], question } });
    c.tick();
    ctx.seen.length = 0;
    return one<{ id: string }>(s.db, "SELECT id FROM questions WHERE state='open' ORDER BY rowid DESC LIMIT 1").id;
  };
  /** A question written straight into the table, as other parts of the product will. */
  const put = (id: string, o: { kind?: string; choices?: object[]; taskId?: string | null; state?: string; at?: number } = {}) => {
    s.db.prepare("INSERT INTO questions (id, project_id, task_id, kind, blocks_text, body_code, body_tech, body_plain, choices, state, created_at) VALUES (?,'p1',?,?,?,?,?,?,?,?,?)")
      .run(id, o.taskId ?? null, o.kind ?? 'out_of_reach', 'The last sync was skipped.', 'out_of_reach', 'GET http://10.0.0.1 timed out', 'The other computer could not be reached.',
        JSON.stringify(o.choices ?? [{ label: 'Try again', action: 'sync', primary: true }, { label: 'Not now', action: 'dismiss' }]), o.state ?? 'open', o.at ?? T0);
    return id;
  };
  const question = (id: string) => ({ ...one<any>(s.db, 'SELECT state, answer, answered_at FROM questions WHERE id=?', id) });
  const task = () => ({ ...one<any>(s.db, "SELECT stage, stage_since, attempts_count FROM tasks WHERE id='N-1'") });
  const wait = () => all<any>(s.db, "SELECT phase, cause_tech, cause_plain FROM phases WHERE task_id='N-1' AND ended_at IS NULL").map((r) => ({ ...r }));
  const lines = () => one<{ n: number }>(s.db, "SELECT count(*) AS n FROM changes WHERE table_name='questions'").n;
  return { s, c, ctx, call, claim, ask, put, question, task, wait, lines };
}

test('the list has the open questions only, oldest first, with both wordings and what may be done', async (t) => {
  const w = await world(t);
  w.put('later', { at: T0 + 60_000_000 });
  w.put('done', { state: 'answered' });
  w.put('gone', { state: 'dismissed' });
  const asked = w.ask();
  const r = await w.call('GET', '/api/questions');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.questions.map((q: any) => q.id), [asked, 'later']);
  const [held, other] = r.json.questions;
  assert.equal(held.kind, 'question');
  assert.equal(held.project, 'Notch');
  assert.equal(held.taskId, 'N-1');
  assert.equal(held.taskTitle, 'Task N-1');
  assert.match(held.body.tech, /Which repository\?/);
  assert.match(held.body.plain, /without an answer from you/);
  assert.match(held.blocks, /waits for your answer/);
  assert.deepEqual(held.choices.map((c: any) => c.label), ['I answered it', 'Drop this task']);
  assert.equal(held.canDismiss, false);
  assert.equal(other.taskId, null);
  assert.equal(other.canDismiss, true);
});

test('the questions need a login, and a read token may look but not answer', async (t) => {
  const w = await world(t);
  w.put('q');
  assert.equal((await w.call('GET', '/api/questions', undefined, '')).status, 401);
  const read = await w.s.makeToken('read');
  assert.equal((await w.call('GET', '/api/questions', undefined, read)).status, 200);
  assert.equal((await w.call('POST', '/api/questions/q/answer', { choice: 'Try again' }, read)).status, 403);
  assert.equal((await w.call('POST', '/api/questions/q/dismiss', undefined, read)).status, 403);
  assert.equal(w.question('q').state, 'open');
});

test('answering "try again" puts the held task back in the queue, where it is claimed again', async (t) => {
  const w = await world(t);
  const id = w.ask();
  assert.equal(w.task().stage, 'held');
  const r = await w.call('POST', `/api/questions/${id}/answer`, { choice: 'I answered it' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, changeId: r.headers.get('x-change-id') });
  assert.deepEqual(w.question(id), { state: 'answered', answer: 'I answered it', answered_at: w.c.now });
  assert.deepEqual(w.task(), { stage: 'ready', stage_since: w.c.now, attempts_count: 0 });
  assert.equal(w.wait()[0].phase, 'waiting_start');
  assert.ok(w.wait()[0].cause_plain, 'the wait has a plain cause');
  assert.deepEqual(w.ctx.seen, [{ topic: 'questions', project: 'N' }, { topic: 'tasks', project: 'N' }]);
  const line = one<any>(w.s.db, 'SELECT actor, via, table_name FROM changes WHERE id=?', r.json.changeId);
  assert.deepEqual({ ...line }, { actor: 'token', via: 'Phone (operate token)', table_name: 'questions' });
  assert.equal(w.claim()?.payload.task.id, 'N-1');
});

test('answering "drop" drops the task and ends its wait', async (t) => {
  const w = await world(t);
  const id = w.ask();
  assert.equal((await w.call('POST', `/api/questions/${id}/answer`, { choice: 'Drop this task' })).status, 200);
  assert.equal(w.task().stage, 'dropped');
  assert.deepEqual(w.wait(), []);
  assert.equal(w.claim(), null);
});

test('Undo reopens the question and puts the task back on hold with its cause, and can itself be undone', async (t) => {
  const w = await world(t);
  const id = w.ask();
  const before = { task: w.task(), wait: w.wait() };
  for (const choice of ['I answered it', 'Drop this task']) {
    const answered = await w.call('POST', `/api/questions/${id}/answer`, { choice });
    const undone = undo(w.s.db, answered.json.changeId);
    assert.equal(undone.table, 'questions');
    assert.deepEqual(w.question(id), { state: 'open', answer: null, answered_at: null });
    assert.deepEqual(w.task(), before.task);
    assert.deepEqual(w.wait(), before.wait);
    const again = undo(w.s.db, undone.changeId);
    assert.equal(w.question(id).answer, choice);
    assert.equal(w.task().stage, choice === 'Drop this task' ? 'dropped' : 'ready');
    undo(w.s.db, again.changeId);
  }
});

test('Undo is refused once the retried task has started again, so the new work is kept', async (t) => {
  const w = await world(t);
  const id = w.ask();
  const answered = await w.call('POST', `/api/questions/${id}/answer`, { choice: 'I answered it' });
  w.c.tick();
  assert.ok(w.claim());
  assert.throws(() => undo(w.s.db, answered.json.changeId), { message: UNDO_CHANGED_SINCE });
  assert.equal(w.task().stage, 'building');
  assert.equal(w.question(id).state, 'answered');
});

test('a choice the server has no action for is recorded, and the task is left alone', async (t) => {
  const w = await world(t);
  w.put('q', { taskId: 'N-1' });
  const r = await w.call('POST', '/api/questions/q/answer', { choice: 'Try again' });
  assert.equal(r.status, 200);
  assert.equal(w.question('q').answer, 'Try again');
  assert.equal(w.task().stage, 'ready');
  assert.deepEqual(w.ctx.seen, [{ topic: 'questions', project: 'N' }]);
  // Later work on the task does not stand in the way of undoing the answer.
  w.claim();
  undo(w.s.db, r.json.changeId);
  assert.equal(w.question('q').state, 'open');
  assert.equal(w.task().stage, 'building');
});

test('an answer to a question about a task that has moved on closes it without moving the task', async (t) => {
  const w = await world(t);
  addTask(w.s.db, 'N-2', 2, { stage: 'merged' });
  w.put('q', { taskId: 'N-2', kind: 'question', choices: [{ label: 'Try again', action: 'retry', primary: true }] });
  assert.equal((await w.call('POST', '/api/questions/q/answer', { choice: 'Try again' })).status, 200);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'merged');
});

test('dismissing closes a question, by the route or by a choice that dismisses, and Undo reopens it', async (t) => {
  const w = await world(t);
  w.put('a'); w.put('b');
  const a = await w.call('POST', '/api/questions/a/dismiss');
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('x-change-id'), a.json.changeId);
  assert.deepEqual(w.question('a'), { state: 'dismissed', answer: null, answered_at: w.c.now });
  assert.deepEqual(w.ctx.seen, [{ topic: 'questions', project: 'N' }]);
  assert.equal((await w.call('POST', '/api/questions/b/answer', { choice: 'Not now' })).status, 200);
  assert.deepEqual(w.question('b'), { state: 'dismissed', answer: 'Not now', answered_at: w.c.now });
  undo(w.s.db, a.json.changeId);
  assert.deepEqual(w.question('a'), { state: 'open', answer: null, answered_at: null });
});

test('a question that holds a task cannot be dismissed, so the task is never left with no way out', async (t) => {
  const w = await world(t);
  const id = w.ask();
  const r = await w.call('POST', `/api/questions/${id}/dismiss`);
  assert.equal(r.status, 409);
  assert.equal(r.json.error, HOLDS_TASK);
  assert.equal(w.question(id).state, 'open');
  assert.equal(w.task().stage, 'held');
  assert.equal(w.lines(), 0);
  assert.deepEqual(w.ctx.seen, []);
});

test('unknown and closed questions and wrong choices are refused in plain words, and nothing changes', async (t) => {
  const w = await world(t);
  w.put('open'); w.put('answered', { state: 'answered' }); w.put('dismissed', { state: 'dismissed' });
  const cases: [string, unknown, number, string][] = [
    ['/api/questions/nope/answer', { choice: 'Try again' }, 404, NOT_THERE],
    ['/api/questions/nope/dismiss', undefined, 404, NOT_THERE],
    ['/api/questions/answered/answer', { choice: 'Try again' }, 409, ALREADY_ANSWERED],
    ['/api/questions/dismissed/dismiss', undefined, 409, ALREADY_DISMISSED],
    ['/api/questions/open/answer', { choice: 'Delete everything' }, 400, WRONG_CHOICE],
    ['/api/questions/open/answer', { choice: 'sync' }, 400, WRONG_CHOICE],
    ['/api/questions/open/answer', {}, 400, NO_CHOICE],
    ['/api/questions/open/answer', { choice: 1 }, 400, NO_CHOICE],
  ];
  for (const [path, body, status, error] of cases) {
    const r = await w.call('POST', path, body);
    assert.deepEqual([r.status, r.json.error], [status, error], `${path} ${JSON.stringify(body)}`);
  }
  assert.equal(w.question('open').state, 'open');
  assert.equal(w.lines(), 0);
  assert.deepEqual(w.ctx.seen, []);
});
