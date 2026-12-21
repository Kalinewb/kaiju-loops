// The six refusals of the Needs you routes, through the real routes: each has a status, a code, a technical and a plain wording.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { questionRoutes } from '../server/routes/questions.ts';
import { QUESTION_REFUSAL_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock());
  seedProject(s.db, joinMachine(s.db).machine_id);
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
  const put = (id: string, o: { choices?: object[]; taskId?: string | null; state?: string } = {}) => {
    s.db.prepare("INSERT INTO questions (id, project_id, task_id, kind, blocks_text, body_code, body_tech, body_plain, choices, state, created_at) VALUES (?,'p1',?,?,?,?,?,?,?,?,?)")
      .run(id, o.taskId ?? null, 'out_of_reach', 'Blocked.', 'out_of_reach', 'timed out', 'The other computer could not be reached.',
        JSON.stringify(o.choices ?? [{ label: 'Try again', action: 'sync', primary: true }, { label: 'Not now', action: 'dismiss' }]), o.state ?? 'open', T0);
    return id;
  };
  return { s, call, put };
}

function refused(r: { status: number; json: any }, status: number, code: (typeof QUESTION_REFUSAL_CODES)[number]) {
  const w = words(code);
  assert.equal(r.status, status);
  assert.equal(r.json.error, w.plain);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
}

test('an unknown question is refused with question_not_there', async (t) => {
  const w = await world(t);
  refused(await w.call('/api/questions/nope/answer', { choice: 'Try again' }), 404, 'question_not_there');
  refused(await w.call('/api/questions/nope/dismiss'), 404, 'question_not_there');
});

test('an answered or dismissed question is refused with its own code', async (t) => {
  const w = await world(t);
  w.put('a'); w.put('d');
  assert.equal((await w.call('/api/questions/a/answer', { choice: 'Try again' })).status, 200);
  refused(await w.call('/api/questions/a/answer', { choice: 'Try again' }), 409, 'question_already_answered');
  assert.equal((await w.call('/api/questions/d/dismiss')).status, 200);
  refused(await w.call('/api/questions/d/dismiss'), 409, 'question_already_dismissed');
});

test('an answer without a text choice, or with a choice that is no button, is refused', async (t) => {
  const w = await world(t);
  w.put('q');
  refused(await w.call('/api/questions/q/answer', {}), 400, 'question_no_choice');
  refused(await w.call('/api/questions/q/answer', { choice: 7 }), 400, 'question_no_choice');
  refused(await w.call('/api/questions/q/answer', { choice: 'Something else' }), 400, 'question_wrong_choice');
});

test('dismissing a question that holds a task is refused', async (t) => {
  const w = await world(t);
  w.s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
  w.put('h', { taskId: 'N-1', choices: [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Drop it', action: 'drop' }, { label: 'Not now', action: 'dismiss' }] });
  refused(await w.call('/api/questions/h/dismiss'), 409, 'question_holds_task');
});

test('the six codes have a technical and a plain wording that differ, and the plain one has no id, path or command', () => {
  assert.deepEqual([...QUESTION_REFUSAL_CODES].sort(), ['question_already_answered', 'question_already_dismissed', 'question_holds_task', 'question_no_choice', 'question_not_there', 'question_wrong_choice']);
  for (const code of QUESTION_REFUSAL_CODES) {
    const { tech, plain } = words(code);
    assert.ok(tech.trim() && plain.trim(), code);
    assert.notEqual(tech, plain, code);
    assert.doesNotMatch(plain, /\/|\\|`|\b[A-Z]+-\d+\b|\b[0-9a-f]{8}-|\bnpm\b|\bgit\b|_/, code);
  }
});
