// Sample data, the rows people read: the moves feed, Needs you, the Plan's ideas, feedback and lessons, all removable.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addSampleProjects, removeSampleData } from '../server/engine/sample-projects.ts';
import { addSampleTalk } from '../server/engine/sample-talk.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const SHOP = 'sample-northwind-shop';
const LEDGER = 'sample-ledger-api';
const KINDS = ['assigned', 'moved', 'priority', 'merged', 'reverted', 'escalated', 'split', 'question', 'red', 'green'];
/** An id, a path, a file name or a model name. */
const BAD = /\b[A-Z]{2}\d?-\d+\b|[0-9a-f]{8}-[0-9a-f]{4}|sample[-_]|https?:|\b\w+\/[\w./-]+|\w\.(ts|md|json)\b|claude|opus|sonnet|haiku|fable|gpt|gemini/i;

const tables = (db: DatabaseSync) => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
const counts = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, one<{ n: number }>(db, `SELECT count(*) AS n FROM "${t}"`).n]));

async function served(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  const before = { events: counts(s.db).events };
  assert.deepEqual(addSampleTalk(s.db, NOW), { added: true });
  const get = async (path: string) => {
    const r = await s.call('GET', path);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  return { s, get, before };
}

test('the moves feed has a line of every kind, newest first, in both wordings', async (t) => {
  const { s, get, before } = await served(t);
  const added = all<{ kind: string; at: number; text_tech: string; text_plain: string }>(s.db, 'SELECT * FROM events ORDER BY rowid LIMIT -1 OFFSET ?', before.events);
  assert.deepEqual(added.map((e) => e.kind).sort(), [...KINDS].sort());
  const { moves } = await get(`/api/now?since=${new Date(NOW).setHours(0, 0, 0, 0)}`);
  assert.ok(moves.length >= 8, `${moves.length} moves`);
  assert.deepEqual(moves.map((m: { at: number }) => m.at), moves.map((m: { at: number }) => m.at).sort((a: number, b: number) => b - a));
  for (const e of added) {
    assert.ok(e.at < NOW && e.text_tech && e.text_plain, e.kind);
    assert.doesNotMatch(e.text_plain, BAD, e.kind);
    assert.ok(moves.some((m: { at: number; text: { plain: string } }) => m.at === e.at && m.text.plain.includes(e.text_plain)), `${e.kind} is not in the feed`);
  }
});

test('Needs you has a decision and an out-of-reach question for each project no machine works on', async (t) => {
  const { s, get } = await served(t);
  const open = (await get('/api/questions')).questions.filter((q: { taskId: string | null }) => q.taskId === null);
  const labels = (q: { choices: { label: string }[] }) => q.choices.map((c) => c.label);
  for (const project of ['Northwind Shop', 'Ledger API']) {
    const mine = open.filter((q: { project: string }) => q.project === project);
    assert.deepEqual(mine.map((q: { kind: string }) => q.kind).sort(), ['out_of_reach', 'question'], project);
    for (const q of mine) {
      assert.equal(q.choices.length, 3);
      assert.ok(q.canDismiss && q.body.tech && q.body.plain && q.blocks);
      for (const text of [q.body.plain, q.blocks, ...labels(q)]) assert.doesNotMatch(text, BAD);
      if (q.kind === 'out_of_reach') assert.deepEqual(labels(q), ['Try again', 'Change address', 'Dismiss']);
    }
  }
  assert.deepEqual(all<{ state: string }>(s.db, "SELECT DISTINCT state FROM questions WHERE state<>'open' ORDER BY state").map((q) => q.state), ['answered', 'dismissed']);
  // Every open one can be answered or dismissed through the route.
  for (const q of open) assert.equal((await s.call('POST', `/api/questions/${q.id}/answer`, { choice: q.choices.at(-1).label })).status, 200);
});

test('there are ideas in every state, and the Plan lists the new ones and those being shaped', async (t) => {
  const { s, get } = await served(t);
  for (const project of [SHOP, LEDGER]) {
    assert.deepEqual(all<{ state: string }>(s.db, 'SELECT state FROM ideas WHERE project_id=? ORDER BY state', project).map((i) => i.state), ['dropped', 'new', 'shaped', 'shaping']);
    // A finished or dropped idea is not listed on the Plan.
    const { ideas } = await get(`/api/plan?project=${project}`);
    assert.deepEqual(ideas.map((i: { state: string }) => i.state).sort(), ['new', 'shaping']);
    for (const i of ideas) assert.doesNotMatch(`${i.text} ${i.status?.plain ?? ''}`, BAD);
  }
});

test('feedback is good and bad, each about a task, and there are two lessons', async (t) => {
  const { s, get } = await served(t);
  const rows = all<{ polarity: string; task_id: string | null; text: string; outcome: string | null; outcome_ref: string | null }>(s.db, 'SELECT * FROM feedback ORDER BY polarity');
  assert.deepEqual(rows.map((f) => f.polarity), ['bad', 'good']);
  assert.ok(rows.every((f) => f.task_id && f.text));
  assert.equal(one<{ project_id: string }>(s.db, 'SELECT project_id FROM lessons WHERE id=?', rows[1].outcome_ref!).project_id, SHOP);
  const lessons = all<{ project_id: string | null; text: string }>(s.db, 'SELECT * FROM lessons');
  assert.equal(lessons.length, 2);
  assert.ok(lessons.every((l) => l.project_id));
  for (const { text } of [...rows, ...lessons]) assert.doesNotMatch(text, BAD);
  assert.ok((await get('/api/feedback/choices')).tasks.length > 0);
});

test('every time is counted back from the given now', () => {
  const times = (now: number) => {
    const db = openDb(':memory:');
    addSampleProjects(db, now);
    addSampleBoard(db, now);
    addSampleTalk(db, now);
    return ['events.at', 'questions.created_at', 'questions.answered_at', 'ideas.created_at', 'feedback.created_at'].map((name) => {
      const [table, column] = name.split('.');
      return all<{ at: number }>(db, `SELECT ${column} AS at FROM ${table} WHERE ${column} IS NOT NULL ORDER BY at`).map((r) => r.at - now);
    });
  };
  const first = times(NOW);
  assert.ok(first.every((list) => list.length > 0 && list.at(-1)! <= 0));
  assert.deepEqual(times(NOW + 400 * 86_400_000), first);
});

test('it adds nothing without the sample tasks, or a second time', () => {
  const db = openDb(':memory:');
  assert.deepEqual(addSampleTalk(db, NOW), { added: false });
  addSampleProjects(db, NOW);
  assert.deepEqual(addSampleTalk(db, NOW), { added: false });
  addSampleBoard(db, NOW);
  addSampleTalk(db, NOW);
  const after = counts(db);
  assert.deepEqual(addSampleTalk(db, NOW), { added: false });
  assert.deepEqual(counts(db), after);
});

test('a fill that fails part way writes nothing', () => {
  const db = openDb(':memory:');
  addSampleProjects(db, NOW);
  addSampleBoard(db, NOW);
  const before = counts(db);
  db.exec("CREATE TRIGGER stop_fill BEFORE INSERT ON lessons BEGIN SELECT RAISE(ABORT, 'stop'); END");
  assert.throws(() => addSampleTalk(db, NOW), /stop/);
  assert.deepEqual(counts(db), before);
});

test('removing the sample data leaves every table with as many rows as before the fill, also after an answer', async (t) => {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  seedPresets(s.db);
  const { machine_id } = joinMachine(s.db);
  seedProject(s.db, machine_id);
  const before = counts(s.db);
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  addSampleTalk(s.db, NOW);
  const q = one<{ id: string }>(s.db, "SELECT id FROM questions WHERE state='open' AND body_code='sample_unreachable'");
  assert.equal((await s.call('POST', `/api/questions/${q.id}/answer`, { choice: 'Try again' })).status, 200);
  assert.equal(removeSampleData(s.db), true);
  assert.deepEqual(counts(s.db), before);
});
