// A text typed with the answer to a question: it is kept as the task's hint, so the next engineer is told it, and one
// Undo takes the answer and the hint back together.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { undo } from '../server/changes.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { questionRoutes } from '../server/routes/questions.ts';
import { taskHintRoutes } from '../server/routes/task-hint.ts';
import { HINT_MAX } from '../shared/task-detail.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const RETRY = [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }];
const ASKED = 'Which repository?';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const app = new Hono<Env>();
  createGuard(app, { db: s.db, auth: s.auth });
  questionRoutes(app, ctx);
  taskHintRoutes(app, ctx);
  const token = await s.makeToken('operate', 'Phone');
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, { incoming: { socket: { remoteAddress: '192.168.1.5' } } });
    return { status: res.status, json: await res.json() as any };
  };
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  /** The engineer picks up the task and asks, which holds it. Returns the question's id. */
  const ask = () => {
    const job = claim()!;
    c.tick();
    finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'needs_you', files_changed: [], question: ASKED } });
    c.tick();
    return one<{ id: string }>(s.db, "SELECT id FROM questions WHERE state='open' ORDER BY rowid DESC LIMIT 1").id;
  };
  /** A question written straight into the table, about N-1, which is put on hold for it. */
  const put = (id: string, code: string, o: { choices?: object[]; stage?: string } = {}) => {
    s.db.prepare("UPDATE tasks SET stage=? WHERE id='N-1'").run(o.stage ?? 'held');
    s.db.prepare("INSERT INTO questions (id, project_id, task_id, kind, blocks_text, body_code, body_tech, body_plain, choices, state, created_at) VALUES (?,'p1','N-1','question','It waits.',?,?,'Waiting.',?,'open',?)")
      .run(id, code, `technical text of ${code}`, JSON.stringify(o.choices ?? RETRY), c.now);
    return id;
  };
  const answer = (id: string, choice: string, text?: unknown) => call('POST', `/api/questions/${id}/answer`, { choice, ...(text === undefined ? {} : { text }) });
  const giveHint = async (text: string) => {
    const r = await call('POST', '/api/tasks/N-1/hint', { text });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const hint = () => one<{ hint: string | null }>(s.db, "SELECT hint FROM tasks WHERE id='N-1'").hint;
  const stage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage;
  const state = (id: string) => ({ ...one<{ state: string; answer: string | null }>(s.db, 'SELECT state, answer FROM questions WHERE id=?', id) });
  const listed = async (id: string) => (await call('GET', '/api/questions')).json.questions.find((q: { id: string }) => q.id === id);
  return { s, call, claim, ask, put, answer, giveHint, hint, stage, state, listed };
}

test('an answer to an engineer\'s question reaches the next build, with the question', async (t) => {
  const w = await world(t);
  const id = w.ask();
  const tech = (await w.listed(id)).body.tech;
  assert.match(tech, /Which repository\?/);
  const r = await w.answer(id, 'I answered it', '  The one named notch.  ');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(Object.keys(r.json).sort(), ['changeId', 'ok']);
  assert.equal(w.stage(), 'ready');
  assert.deepEqual(w.state(id), { state: 'answered', answer: 'I answered it' });
  const job = w.claim()!;
  assert.equal((job.payload as { task: { hint: string } }).task.hint, `The question was: ${tech}\nThe owner answered: The one named notch.`);
});

test('a question stored under the earlier code also names what was asked', async (t) => {
  const w = await world(t);
  w.put('q', 'needs_you');
  assert.equal((await w.answer('q', 'Try again', 'Yes.')).status, 200);
  assert.equal(w.hint(), 'The question was: technical text of needs_you\nThe owner answered: Yes.');
});

for (const code of ['question_attempts_cap', 'question_cannot_split']) {
  test(`for ${code} the hint is the trimmed text alone`, async (t) => {
    const w = await world(t);
    w.put('q', code);
    assert.equal((await w.answer('q', 'Try again', '\n  Start with the parser.  ')).status, 200);
    assert.equal(w.hint(), 'Start with the parser.');
    assert.equal(w.stage(), 'ready');
  });
}

for (const earlier of ['Keep it small.', null]) {
  test(`Undo takes the answer and the hint back together, ${earlier ? 'to the earlier hint' : 'to no hint'}, and can be undone`, async (t) => {
    const w = await world(t);
    const id = w.ask();
    if (earlier) await w.giveHint(earlier);
    const r = await w.answer(id, 'I answered it', 'This one.');
    const given = w.hint();
    assert.match(given!, /This one\./);

    const undone = undo(w.s.db, r.json.changeId);
    assert.deepEqual(w.state(id), { state: 'open', answer: null });
    assert.equal(w.stage(), 'held');
    assert.equal(w.hint(), earlier);

    const redone = undo(w.s.db, undone.changeId);
    assert.deepEqual(w.state(id), { state: 'answered', answer: 'I answered it' });
    assert.equal(w.stage(), 'ready');
    assert.equal(w.hint(), given);

    undo(w.s.db, redone.changeId);
    assert.equal(w.hint(), earlier);
  });
}

test('an answer without a text leaves the hint alone, and is undone also after a later hint', async (t) => {
  const w = await world(t);
  const id = w.ask();
  await w.giveHint('Before.');
  const r = await w.answer(id, 'I answered it');
  assert.equal(w.hint(), 'Before.');
  await w.giveHint('After.');
  undo(w.s.db, r.json.changeId);
  assert.deepEqual(w.state(id), { state: 'open', answer: null });
  assert.equal(w.stage(), 'held');
  assert.equal(w.hint(), 'After.');
});

test('an answer with a text is not undone after a later hint', async (t) => {
  const w = await world(t);
  const id = w.ask();
  const r = await w.answer(id, 'I answered it', 'This one.');
  await w.giveHint('After.');
  assert.throws(() => undo(w.s.db, r.json.changeId), (e: { status?: number; extra?: { code?: string } }) => e.status === 409 && e.extra?.code === 'undo_changed_since');
  assert.equal(w.hint(), 'After.');
  assert.equal(w.stage(), 'ready');
  assert.equal(w.state(id).state, 'answered');
});

const IGNORED: [string, string, string, { choices?: object[]; stage?: string }][] = [
  ['with "Drop this task"', 'question_attempts_cap', 'Drop this task', {}],
  ['to a question about a machine that failed', 'question_env_cap', 'Try again', {}],
  ['to an approval', 'question_needs_ok', 'Send it back', { choices: [{ label: 'Merge it', action: 'approve', primary: true }, { label: 'Send it back', action: 'retry' }] }],
  ['to a task that is too big', 'triage_too_big_question', 'Try again', {}],
  ['about a task that has moved on', 'question_attempts_cap', 'Try again', { stage: 'merged' }],
];
for (const [what, code, choice, o] of IGNORED) {
  test(`a text sent ${what} is ignored`, async (t) => {
    const w = await world(t);
    w.put('q', code, o);
    w.s.db.prepare("UPDATE tasks SET hint='Kept.' WHERE id='N-1'").run();
    // Also one that would be too long: what is not read is not refused.
    const r = await w.answer('q', choice, 'x'.repeat(HINT_MAX + 1));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(w.hint(), 'Kept.');
    assert.equal(w.state('q').answer, choice);
  });
}

test('the longest text is taken, and one more character is refused and changes nothing', async (t) => {
  const w = await world(t);
  w.put('q', 'question_attempts_cap');
  const refused = await w.answer('q', 'Try again', 'x'.repeat(HINT_MAX + 1));
  assert.equal(refused.status, 400);
  assert.equal(refused.json.code, 'hint_too_long');
  assert.equal(refused.json.error, words('hint_too_long').plain);
  assert.equal(refused.json.tech, words('hint_too_long').tech);
  assert.deepEqual(w.state('q'), { state: 'open', answer: null });
  assert.equal(w.stage(), 'held');
  assert.equal(w.hint(), null);
  assert.equal(one<{ n: number }>(w.s.db, 'SELECT count(*) AS n FROM changes').n, 0);

  assert.equal(HINT_MAX, 1000);
  assert.equal((await w.answer('q', 'Try again', `  ${'x'.repeat(HINT_MAX)}  `)).status, 200);
  assert.equal(w.hint(), 'x'.repeat(HINT_MAX));
});

for (const text of ['   \n ', 7, null]) {
  test(`${JSON.stringify(text)} as a text counts as none`, async (t) => {
    const w = await world(t);
    w.put('q', 'question_attempts_cap');
    w.s.db.prepare("UPDATE tasks SET hint='Kept.' WHERE id='N-1'").run();
    assert.equal((await w.answer('q', 'Try again', text)).status, 200);
    assert.equal(w.hint(), 'Kept.');
    assert.equal(w.stage(), 'ready');
  });
}

test('the list says which questions take a text: those four kinds, while the task is on hold', async (t) => {
  const w = await world(t);
  const takes = ['question_engineer_asks', 'needs_you', 'question_attempts_cap', 'question_cannot_split'];
  for (const code of [...takes, 'question_env_cap', 'question_needs_ok', 'triage_too_big_question']) w.put(code, code);
  w.put('no-retry', 'question_attempts_cap', { choices: [{ label: 'Drop this task', action: 'drop' }] });
  for (const code of takes) assert.equal((await w.listed(code)).takesAnswer, true, code);
  for (const id of ['question_env_cap', 'question_needs_ok', 'triage_too_big_question', 'no-retry']) assert.equal('takesAnswer' in await w.listed(id), false, id);

  w.s.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
  for (const code of takes) assert.equal('takesAnswer' in await w.listed(code), false, code);
});
