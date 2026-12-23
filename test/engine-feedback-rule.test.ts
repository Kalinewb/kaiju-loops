// Bad feedback can become a rule the team keeps: the product manager's triage of a task that came from it may answer with
// one. The rule is a lesson, no task is made of the note, the history says which it became, and Undo takes it all back.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { applyTriage, triageWords } from '../server/engine/roles/pm.ts';
import type { BuildPayload, ClaimedJob, RolePayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const ANSWER = {
  decision: 'now', size: 'S', risk: 'low', priority: 'medium', priority_reason: 'The owner asked for it.',
  checks: [{ cmd: 'npm test', expect: 'exit0' }], files: ['web/src/colours.ts'],
};
const RULE = 'Always use the colours the owner chose.';
const RULED = { ...ANSWER, decision: 'never', checks: [], files: [], rule: RULE };
const RULE_LINE = 'Your feedback became a rule: the team is told it before every task from now on. No task was made of it.';
const PREFIX = 'This comes from your feedback. ';
const TABLES = ['ideas', 'tasks', 'phases', 'events', 'changes', 'jobs', 'questions', 'feedback', 'lessons'];

const rows = (db: DatabaseSync, table: string) => all(db, `SELECT * FROM ${table} ORDER BY rowid`).map((r) => ({ ...r }));

/** A project with a running loop; its one task, N-1, is merged, so that nothing but triage is there to hand out. */
async function world(t: { after: (f: () => void) => void }, o: { maintain?: boolean } = {}) {
  const s = setup(); t.after(s.close);
  await s.login();
  const c = clock(Date.now() + 1000); const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  seedProject(s.db, machine);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  if (o.maintain) s.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state) VALUES ('m','p1','Look after','maintain',1,'running')").run();

  const claim = (): ClaimedJob => {
    c.tick();
    const job = claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
    assert.ok(job, 'a job was handed out');
    return job;
  };
  const answer = (job: ClaimedJob, a: unknown) => finishWork(ctx, machine, job.id, { result: { outcome: 'ok', answer: a } });
  /** Sends bad feedback about the merged task, which makes N-2 in triage. */
  const bad = async (note = 'Always use my colours', about: unknown = { kind: 'task', id: 'N-1' }) => {
    const r = await s.call('POST', '/api/feedback', { verdict: 'bad', about, note });
    assert.equal(r.status, 201);
    return r.json.id as string;
  };
  const task = (id = 'N-2') => one<Record<string, unknown>>(s.db, 'SELECT * FROM tasks WHERE id=?', id);
  const feedback = () => rows(s.db, 'feedback')[0];
  const lessons = () => rows(s.db, 'lessons');
  const moves = (id = 'N-2') => all<{ text_code: string; text_tech: string; text_plain: string }>(s.db,
    "SELECT text_code, text_tech, text_plain FROM events WHERE task_id=? AND kind='moved' AND text_code LIKE 'triage%' ORDER BY rowid", id);
  const snapshot = () => TABLES.map((name) => rows(s.db, name));
  const lastChange = () => one<{ id: string }>(s.db, "SELECT id FROM changes WHERE table_name='tasks' ORDER BY rowid DESC LIMIT 1").id;
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  return { ...s, c, ctx, claim, answer, bad, task, feedback, lessons, moves, snapshot, lastChange, undo };
}

const schemaOf = (job: ClaimedJob) => (job.payload as RolePayload).schema as { required: string[]; properties: Record<string, { type: string }> };

test('(1) the job for a task from bad feedback asks for a rule, with and without a maintenance loop', async (t) => {
  for (const maintain of [false, true]) {
    const w = await world(t, { maintain });
    await w.bad();
    const job = w.claim();
    const schema = schemaOf(job);
    assert.equal(schema.properties.rule.type, 'string');
    assert.ok(schema.required.includes('rule'));
    assert.equal(schema.required.includes('kind'), maintain);
    assert.deepEqual(schema.required, Object.keys(schema.properties));
    assert.match((job.payload as RolePayload).prompt, /bad feedback.*rule/);
  }
});

test('(1) the job for an ordinary idea asks for no rule', async (t) => {
  for (const maintain of [false, true]) {
    const w = await world(t, { maintain });
    assert.equal((await w.call('POST', '/api/ideas', { text: 'Show the battery', project: 'p1' })).status, 201);
    const job = w.claim();
    assert.ok(!('rule' in schemaOf(job).properties));
    assert.doesNotMatch((job.payload as RolePayload).prompt, /bad feedback/);
  }
});

test('(2) a rule drops the task, adds one lesson, says so once in the history, and the next build is told it', async (t) => {
  const w = await world(t);
  const feedbackId = await w.bad();
  w.answer(w.claim(), { ...RULED, rule: `  ${RULE}\n` });

  assert.equal(w.task().stage, 'dropped');
  const [lesson] = w.lessons();
  assert.equal(w.lessons().length, 1);
  assert.deepEqual([lesson.project_id, lesson.text, lesson.source, lesson.source_ref, lesson.active], ['p1', RULE, 'feedback', feedbackId, 1]);
  assert.deepEqual([w.feedback().outcome, w.feedback().outcome_ref], ['rule', lesson.id]);
  assert.equal(one<{ state: string }>(w.db, 'SELECT state FROM ideas').state, 'dropped');
  const moves = w.moves();
  assert.deepEqual(moves.map((m) => [m.text_code, m.text_plain]), [['triage_rule', RULE_LINE]]);
  assert.ok(moves[0].text_tech.includes(RULE));
  assert.equal(all(w.db, "SELECT 1 FROM phases WHERE task_id='N-2' AND ended_at IS NULL").length, 0);

  addTask(w.db, 'N-3', 3);
  const build = w.claim();
  assert.equal(build.payload.kind, 'build');
  assert.deepEqual((build.payload as BuildPayload).lessons, [RULE]);
});

test('(3) a rule with another decision, on two lines or too long is refused, and nothing is written', async (t) => {
  const w = await world(t);
  await w.bad();
  const before = w.snapshot();
  for (const answer of [
    { ...ANSWER, rule: RULE },
    { ...RULED, decision: 'later' },
    { ...RULED, rule: 'Use my colours.\nAnd my font.' },
    { ...RULED, rule: 'Use my colours.\u2028And my font.' },
    { ...RULED, rule: 'x'.repeat(301) },
    { ...RULED, rule: 7 },
    { ...RULED, rule: null },
  ]) {
    const r = applyTriage(w.ctx, 'N-2', answer);
    assert.ok(!r.ok, JSON.stringify(answer));
    assert.equal(r.code, 'triage_invalid');
    assert.deepEqual(w.snapshot(), before);
  }
  assert.ok(applyTriage(w.ctx, 'N-2', { ...RULED, rule: 'x'.repeat(300) }).ok, '300 characters is still a rule');
});

test('(4) without a rule the task is sorted as ever, and the history says it comes from the feedback', async (t) => {
  const cases = [
    ['now', 'ready', 'triage_now', {}],
    ['now', 'ready', 'triage_now', { rule: '  ' }],
    ['later', 'held', 'triage_later', { rule: '' }],
    ['never', 'dropped', 'triage_never', { rule: '' }],
  ] as const;
  for (const [decision, stage, code, extra] of cases) {
    const w = await world(t);
    await w.bad();
    w.answer(w.claim(), { ...ANSWER, decision, ...extra });
    assert.equal(w.task().stage, stage);
    assert.deepEqual(w.moves().map((m) => [m.text_code, m.text_plain]), [[code, PREFIX + triageWords(code).plain]]);
    assert.equal(w.lessons().length, 0);
    assert.equal(w.feedback().outcome, 'task');
    if (stage === 'held') {
      const wait = one<{ cause_plain: string }>(w.db, "SELECT cause_plain FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
      assert.equal(wait.cause_plain, triageWords(code).plain, 'the wait keeps its own words');
    }
  }
});

test('(4) a task from feedback that is too big says so, and its wait and question keep their words', async (t) => {
  const w = await world(t);
  await w.bad();
  w.answer(w.claim(), { ...ANSWER, size: 'L' });
  assert.deepEqual(w.moves().map((m) => [m.text_code, m.text_plain]), [['triage_too_big', PREFIX + triageWords('triage_too_big').plain]]);
  const wait = one<{ cause_plain: string }>(w.db, "SELECT cause_plain FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  assert.equal(wait.cause_plain, triageWords('triage_too_big').plain);
  const question = one<{ body_plain: string }>(w.db, "SELECT body_plain FROM questions WHERE task_id='N-2' AND state='open'");
  assert.equal(question.body_plain, triageWords('triage_too_big_question').plain);
});

test('(5) feedback about the screen, shaped on Plan later, can become a rule too, and Undo takes that back', async (t) => {
  const w = await world(t);
  const feedbackId = await w.bad('Always use my colours', { kind: 'screen', name: 'the figures' });
  const ideaId = String(w.feedback().outcome_ref);
  assert.equal(w.feedback().outcome, null);
  assert.equal((await w.call('POST', `/api/ideas/${ideaId}/shape`, {})).status, 200);
  const job = w.claim();
  assert.ok(schemaOf(job).required.includes('rule'));
  w.answer(job, RULED);
  const [lesson] = w.lessons();
  assert.deepEqual([lesson.project_id, lesson.text, lesson.source_ref], ['p1', RULE, feedbackId]);
  assert.deepEqual([w.feedback().outcome, w.feedback().outcome_ref], ['rule', lesson.id]);
  assert.equal(w.task().stage, 'dropped');

  assert.equal((await w.undo(w.lastChange())).status, 200);
  assert.equal(w.lessons().length, 0);
  assert.deepEqual([w.feedback().outcome, w.feedback().outcome_ref], [null, ideaId]);
  assert.equal(w.task().stage, 'triage');
  assert.ok(schemaOf(w.claim()).required.includes('rule'), 'the product manager is asked again');
});

test('(6) for an ordinary idea a rule in the answer is ignored and makes no lesson', async (t) => {
  for (const rule of [RULE, 'two\nlines', 7]) {
    const w = await world(t);
    assert.equal((await w.call('POST', '/api/ideas', { text: 'Show the battery', project: 'p1' })).status, 201);
    const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, rule });
    assert.ok(r.ok);
    assert.equal(r.stage, 'ready');
    assert.deepEqual(r.ignored, ['rule']);
    assert.equal(r.text.plain, triageWords('triage_now').plain);
    assert.equal(w.lessons().length, 0);
  }
});

test('(7) Undo takes the rule back and Undo of that brings it again, also after a build has used it', async (t) => {
  const w = await world(t);
  await w.bad();
  const job = w.claim();
  const before = { task: w.task(), feedback: w.feedback() };
  w.answer(job, RULED);
  const after = { task: w.task(), feedback: w.feedback(), lessons: w.lessons() };

  const roundTrip = async (changeId: string, used: number) => {
    assert.equal(w.lessons()[0].used, used);
    const undone = await w.undo(changeId);
    assert.equal(undone.status, 200);
    assert.deepEqual({ task: w.task(), feedback: w.feedback() }, before);
    assert.equal(w.lessons().length, 0);
    assert.deepEqual(all(w.db, "SELECT cause_code FROM phases WHERE task_id='N-2' AND ended_at IS NULL").map((p) => p.cause_code), ['waiting_pm']);
    const redone = await w.undo(undone.json.changeId);
    assert.equal(redone.status, 200);
    assert.deepEqual({ task: w.task(), feedback: w.feedback(), lessons: w.lessons() }, { ...after, lessons: [{ ...after.lessons[0], used: 0 }] });
    return redone.json.changeId as string;
  };
  const again = await roundTrip(w.lastChange(), 0);

  addTask(w.db, 'N-3', 3);
  assert.equal(w.claim().payload.kind, 'build');
  await roundTrip(again, 1);
});

test('(7) Undo is refused once the lesson was changed, and nothing moves', async (t) => {
  const w = await world(t);
  await w.bad();
  w.answer(w.claim(), RULED);
  w.db.prepare('UPDATE lessons SET active=0').run();
  const before = w.snapshot();
  assert.equal((await w.undo(w.lastChange())).status, 409);
  assert.deepEqual(w.snapshot(), before);
});
