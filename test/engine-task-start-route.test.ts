// POST /api/tasks/:id/start: the owner starts a stopped task again. It goes back to ready, waiting for its turn, with one
// line in its story and one Undo line; a task held for any other reason, or not held, is refused and nothing changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Words } from '../shared/api.ts';
import type { WordCode } from '../shared/words.ts';
import { START_REFUSAL_CODES, WAIT_CODES, isWordCode, words } from '../shared/words.ts';
import type { ClaimedJob } from '../shared/runner-api.ts';
import { claimWork } from '../server/engine/claim.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const both = (w: Words, what: string) => { assert.ok(w.tech.trim(), `${what}: no technical wording`); assert.ok(w.plain.trim(), `${what}: no plain wording`); };

async function world(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  const claim = (): ClaimedJob | null => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const stop = (id = 'N-1') => s.call('POST', `/api/tasks/${id}/stop`);
  const start = (id = 'N-1') => s.call('POST', `/api/tasks/${id}/start`);
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const task = () => one<any>(s.db, "SELECT * FROM tasks WHERE id='N-1'");
  const open = () => all<any>(s.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  const questions = () => one<any>(s.db, "SELECT count(*) AS n FROM questions WHERE task_id='N-1'").n;
  return { ...s, claim, stop, start, undo, task, open, questions };
}

test('Stop then Start: the task is ready, waiting for its turn, with its line in the story, and the claim hands it out again', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE tasks SET attempts_count=1 WHERE id='N-1'").run();
  const first = w.claim()!;
  assert.equal((await w.stop()).status, 200);
  assert.equal(w.task().stage, 'held');
  const attemptsBefore = w.task().attempts_count;

  const r = await w.start();
  assert.equal(r.status, 200);
  assert.ok(r.json.changeId);
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.equal(r.json.note.code, 'task_started'); both(r.json.note, 'note');
  assert.equal(r.json.note.plain, words('task_started').plain);
  assert.match(r.json.note.plain, /started this task again/);
  assert.equal(w.task().stage, 'ready');
  assert.equal(w.task().attempts_count, attemptsBefore, 'attempts_count is unchanged');

  const [phase, ...rest] = w.open();
  assert.equal(rest.length, 0, 'one open phase');
  assert.equal(phase.phase, 'waiting_start'); assert.equal(phase.cause_code, 'waiting_start');
  both({ tech: phase.cause_tech, plain: phase.cause_plain } as Words, 'cause');
  assert.ok(WAIT_CODES.includes(phase.cause_code));
  assert.equal(w.questions(), 0);

  const e = all<any>(w.db, "SELECT * FROM events WHERE task_id='N-1' AND text_code='task_started'");
  assert.equal(e.length, 1);
  assert.equal(e[0].actor_kind, 'owner'); assert.equal(e[0].kind, 'moved');
  both({ tech: e[0].text_tech, plain: e[0].text_plain } as Words, 'event');
  assert.equal(e[0].text_plain, 'You started this task again. It is waiting for its turn.');

  const again = w.claim()!;
  assert.ok(again, 'the task can be claimed again');
  assert.notEqual(again.id, first.id);
  assert.equal(w.task().stage, 'building');
  assert.equal(w.task().attempts_count, attemptsBefore, 'a claim does not count an attempt');
  assert.equal(all(w.db, "SELECT 1 FROM attempts WHERE task_id='N-1'").length, 2, 'a fresh attempt');
});

test('Undo of the Start holds the task again with its cause and no question, and the Undo of that Undo makes it ready again', async (t) => {
  const w = await world(t);
  await w.stop();
  const started = await w.start();
  const u = await w.undo(started.json.changeId);
  assert.equal(u.status, 200);
  assert.equal(w.task().stage, 'held');
  assert.equal(w.open().length, 1); assert.equal(w.open()[0].phase, 'held'); assert.equal(w.open()[0].cause_code, 'held_stopped');
  both({ tech: w.open()[0].cause_tech, plain: w.open()[0].cause_plain } as Words, 'cause');
  assert.equal(w.questions(), 0);
  assert.equal(w.claim(), null, 'a held task is not handed out');

  const redo = await w.undo(u.json.changeId);
  assert.equal(redo.status, 200);
  assert.equal(w.task().stage, 'ready');
  assert.equal(w.open().length, 1); assert.equal(w.open()[0].cause_code, 'waiting_start');
  assert.ok(w.claim(), 'the task can be claimed again');
});

test('a held task with an open question is refused, and nothing changes', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
  w.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('phq','N-1','p1','held','held','held','On hold until you answer or decide. Nothing runs on it meanwhile.','template',0)").run();
  w.db.prepare("INSERT INTO questions (id, project_id, task_id, kind, blocks_text, body_code, body_tech, body_plain, body_plain_by, choices, created_at) VALUES ('q1','p1','N-1','question','x','needs_you','t','p','template','[]',0)").run();
  const snap = () => JSON.stringify([all(w.db, 'SELECT * FROM tasks'), all(w.db, 'SELECT * FROM events'), all(w.db, 'SELECT * FROM questions'), all(w.db, 'SELECT * FROM changes'), all(w.db, 'SELECT * FROM phases')]);
  const before = snap();
  const r = await w.start();
  assert.equal(r.status, 409); assert.equal(r.json.code, 'start_task_not_stopped');
  assert.equal(snap(), before);
});

test('each refusal answers its word code with both wordings, and changes nothing', async (t) => {
  const w = await world(t);
  const checks = JSON.stringify([{ cmd: 'true', expect: 'exit0' }]);
  const addTask = (id: string, stage: string) => w.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES (?,'p1',?,?,?,0,?,0,0)")
    .run(id, Number(id.slice(2)), id, stage, checks);
  for (const [id, stage] of [['N-2', 'merged'], ['N-3', 'building'], ['N-4', 'triage'], ['N-5', 'dropped']]) addTask(id, stage);
  const snap = () => JSON.stringify([all(w.db, 'SELECT * FROM tasks'), all(w.db, 'SELECT * FROM events'), all(w.db, 'SELECT * FROM questions'), all(w.db, 'SELECT * FROM changes')]);
  const before = snap();
  const expected: [string, string, number][] = [
    ['N-404', 'refusal_task_gone', 404], ['N-1', 'start_task_not_stopped', 409], ['N-2', 'start_task_not_stopped', 409],
    ['N-3', 'start_task_not_stopped', 409], ['N-4', 'start_task_not_stopped', 409], ['N-5', 'start_task_not_stopped', 409],
  ];
  const seen = new Set<string>();
  for (const [id, code, status] of expected) {
    const r = await w.start(id);
    assert.equal(r.status, status, id);
    assert.equal(r.json.code, code, id);
    assert.ok(r.json.tech?.trim(), `${id}: no technical wording`);
    assert.equal(r.json.error, words(code as WordCode).plain, `${id}: the plain wording is the message`);
    seen.add(r.json.code);
  }
  for (const code of START_REFUSAL_CODES) { assert.ok(isWordCode(code)); assert.ok(seen.has(code), `${code} was never answered`); }
  assert.equal(snap(), before);
  // Starting twice: the second finds a ready task and is refused.
  await w.stop();
  assert.equal((await w.start()).status, 200);
  assert.equal((await w.start()).json.code, 'start_task_not_stopped');
});
