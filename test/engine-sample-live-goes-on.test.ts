// The live sample goes on: with IDEA_COUNT made-up ideas there, the oldest finished one is removed with everything
// recorded about it, and the next one arrives, so neither the board nor the data grows without end.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { sampleIdeas } from '../runner/sample-runner.ts';
import { record } from '../server/changes.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { fillSampleData, recordSampleChoice, removeSampleData } from '../server/engine/sample.ts';
import { IDEA_COUNT, IDEA_EVERY_MS, startLiveSample } from '../server/engine/sample-live.ts';
import { removeSampleTask } from '../server/engine/sample-projects.ts';
import { all, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const LIVE = 'sample-pocket-notes';
const DAY = 86_400_000;

const tables = (db: DatabaseSync) => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
const counts = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, one<{ n: number }>(db, `SELECT count(*) AS n FROM "${t}"`).n]));
/** Every table's size but the usage figures', which grow with each turn until they are 8 days old. */
const sizes = (db: DatabaseSync) => { const { limit_samples, ...rest } = counts(db); return rest; };
/** Every row of every table, to see that nothing at all changed. */
const dump = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, all(db, `SELECT * FROM "${t}"`).map((r) => JSON.stringify(r)).sort()]));

/** The made-up ideas by number, each with its task. */
const ideas = (db: DatabaseSync) => all<{ id: string; text: string; task: string }>(db,
  "SELECT id, text, task_ids ->> 0 AS task FROM ideas WHERE id LIKE 'sample-live-idea-%' ORDER BY CAST(substr(id, 18) AS INTEGER)");
const numbers = (db: DatabaseSync) => ideas(db).map((i) => Number(i.id.slice('sample-live-idea-'.length)));
const oneTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
/** Which tables hold a row that names this id, as itself and not as the start of a longer number. */
function naming(db: DatabaseSync, id: string): string[] {
  const name = new RegExp(`(?<![A-Za-z0-9])${id}(?![0-9])`);
  return tables(db).filter((t) => all(db, `SELECT * FROM "${t}"`).some((row) => name.test(JSON.stringify(row))));
}

function insert(db: DatabaseSync, table: string, row: Record<string, SQLInputValue>): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(row));
}

/** A data folder with the sample data and its live project, and the server's timer and clock moved by hand. */
async function world(t: TestContext) {
  const s = setup();
  await s.login();
  seedPresets(s.db);
  recordSampleChoice(s.db); // stays after a removal, so it is part of what is compared
  const empty = counts(s.db);
  const timers = new Set<() => void>();
  let at = Date.now() - 24 * 3_600_000;
  assert.equal(fillSampleData(s.db, at).added, true);
  const live = startLiveSample({
    db: s.db, dataDir: s.dir, server: 'http://127.0.0.1:1', now: () => at, pollMs: 20, workMs: 0,
    every: (run) => { timers.add(run); return () => { timers.delete(run); }; },
  });
  t.after(async () => { await live.stop(); s.close(); });
  await live.sync();
  assert.ok(live.runner());
  const turn = (n = 1) => { for (let i = 0; i < n; i++) { at += IDEA_EVERY_MS; for (const run of timers) run(); } };
  return { s, db: s.db, empty, turn, now: () => at };
}
type World = Awaited<ReturnType<typeof world>>;

/**
 * Ends a task as merged, leaving what a team's work on it leaves: an attempt, a job with its log folder, phases, events, a
 * check run, a model run, a question, feedback and undo lines. Returns the job's id.
 */
function end({ db, s, now }: World, taskId: string, jobState: 'done' | 'queued' | 'leased' = 'done'): string {
  const at = now();
  const id = (name: string) => `${taskId}-${name}`;
  const before = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId)!;
  db.prepare('UPDATE phases SET ended_at=? WHERE task_id=? AND ended_at IS NULL').run(at, taskId);
  db.prepare(`UPDATE tasks SET stage='merged', merged_at=?, checks='[{"cmd":"true","expect":"exit0"}]' WHERE id=?`).run(at, taskId);
  insert(db, 'attempts', { id: id('attempt'), task_id: taskId, n: 1, started_at: at, ended_at: at, outcome: 'merged' });
  insert(db, 'jobs', { id: id('job'), kind: 'build', task_id: taskId, attempt_id: id('attempt'), project_id: LIVE, state: jobState, created_at: at });
  mkdirSync(join(s.dir, 'logs', id('job')), { recursive: true });
  writeFileSync(join(s.dir, 'logs', id('job'), 'job.log'), 'made-up work\n');
  insert(db, 'phases', { id: id('phase'), task_id: taskId, attempt_id: id('attempt'), project_id: LIVE, phase: 'building', started_at: at, ended_at: at });
  insert(db, 'events', { id: id('event'), at, project_id: LIVE, task_id: taskId, actor_kind: 'system', kind: 'merged', text_tech: `${taskId} merged` });
  insert(db, 'check_runs', { id: id('check'), job_id: id('job'), attempt_id: id('attempt'), layer: 'own', cmd: 'true' });
  insert(db, 'model_runs', { id: id('run'), job_id: id('job'), attempt_id: id('attempt'), task_id: taskId, project_id: LIVE, role: 'build', started_at: at });
  insert(db, 'questions', { id: id('question'), project_id: LIVE, task_id: taskId, kind: 'question', state: 'answered', created_at: at });
  insert(db, 'feedback', { id: id('feedback'), polarity: 'good', about: 'task', task_id: taskId, created_at: at });
  const change = { actor: 'system', via: 'engine' };
  record(db, { ...change, table: 'tasks', rowId: taskId, before, after: db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId)! });
  record(db, { ...change, table: 'feedback', rowId: id('feedback'), before: null, after: { polarity: 'good' } });
  const idea = (before as { source_ref: string }).source_ref;
  db.prepare("UPDATE ideas SET state='shaped' WHERE id=?").run(idea);
  record(db, { ...change, table: 'ideas', rowId: idea, before: { state: 'shaping' }, after: { state: 'shaped' } });
  return id('job');
}

test('with twelve ideas, the oldest finished one makes room for the thirteenth, and nothing of it stays', async (t) => {
  const w = await world(t);
  w.turn(IDEA_COUNT);
  const [first, second] = ideas(w.db);
  const job = end(w, first.task);
  end(w, second.task);
  assert.ok(naming(w.db, first.task).length > 5);
  assert.ok(existsSync(join(w.s.dir, 'logs', job)));

  w.turn();
  assert.deepEqual(numbers(w.db), oneTo(13).slice(1), 'only the oldest went');
  assert.deepEqual(naming(w.db, first.task), []);
  assert.deepEqual(naming(w.db, first.id), []);
  assert.equal(existsSync(join(w.s.dir, 'logs', job)), false);
  assert.ok(naming(w.db, second.task).includes('changes'), 'the undo lines of another task stay');
  const added = ideas(w.db).at(-1)!;
  assert.equal(added.text, sampleIdeas(1));
  assert.deepEqual({ ...one<object>(w.db, 'SELECT body, stage, source_ref FROM tasks WHERE id=?', added.task) },
    { body: sampleIdeas(1), stage: 'triage', source_ref: 'sample-live-idea-13' });
});

test('after forty turns there are twelve ideas at most, no task id twice, and no table has grown since turn twenty', async (t) => {
  const w = await world(t);
  const tasks: string[] = [];
  let atTwenty: ReturnType<typeof sizes> | undefined;
  for (let turn = 1; turn <= 40; turn++) {
    w.turn();
    const added = ideas(w.db).at(-1)!;
    assert.equal(added.id, `sample-live-idea-${turn}`);
    assert.equal(added.text, sampleIdeas((turn - 1) % IDEA_COUNT + 1));
    tasks.push(added.task);
    end(w, added.task);
    assert.ok(ideas(w.db).length <= IDEA_COUNT);
    if (turn === 20) atTwenty = sizes(w.db);
  }
  assert.equal(new Set(tasks).size, 40);
  assert.deepEqual(sizes(w.db), atTwenty);
  assert.deepEqual(all(w.db, 'PRAGMA foreign_key_check'), []);

  assert.equal(removeSampleData(w.db), true);
  assert.deepEqual(counts(w.db), w.empty);
});

test('nothing is added or removed while none has ended, or the only ended one still has a job', async (t) => {
  const w = await world(t);
  w.turn(IDEA_COUNT);
  const unchanged = () => {
    const before = sizes(w.db), had = ideas(w.db);
    w.turn(3);
    assert.deepEqual(sizes(w.db), before);
    assert.deepEqual(ideas(w.db), had);
  };
  unchanged();

  const job = end(w, ideas(w.db)[0].task, 'leased');
  unchanged();
  w.db.prepare("UPDATE jobs SET state='queued' WHERE id=?").run(job);
  unchanged();
  w.db.prepare("UPDATE jobs SET state='done' WHERE id=?").run(job);
  w.turn();
  assert.deepEqual(numbers(w.db), oneTo(13).slice(1));
});

test('a dropped task makes room too, also when it is the newest, and neither number is used again', async (t) => {
  const w = await world(t);
  w.turn(IDEA_COUNT);
  const newest = ideas(w.db).at(-1)!;
  w.db.prepare("UPDATE tasks SET stage='dropped' WHERE id=?").run(newest.task);
  w.turn();
  assert.deepEqual(numbers(w.db), [...oneTo(11), 13]);
  assert.notEqual(ideas(w.db).at(-1)!.task, newest.task);
});

test('a task or a test run that only points at the removed one stays, without the pointer', async (t) => {
  const w = await world(t);
  w.turn(IDEA_COUNT);
  const first = ideas(w.db)[0];
  end(w, first.task);
  insert(w.db, 'tasks', { id: 'part', project_id: LIVE, seq: 900, title: 'A part', stage_since: w.now(), parent_id: first.task, created_at: w.now(), updated_at: w.now() });
  insert(w.db, 'batches', { id: 'suite', project_id: LIVE, sha: 'abc', started_at: w.now(), culprit_task_id: first.task });
  // An idea of the owner that had become the same task is the owner's to keep.
  insert(w.db, 'ideas', { id: 'mine', text: 'An idea of the owner', state: 'shaped', task_ids: JSON.stringify([first.task]), created_at: w.now() });

  w.turn();
  assert.equal(one<{ parent_id: string | null }>(w.db, "SELECT parent_id FROM tasks WHERE id='part'").parent_id, null);
  assert.equal(one<{ culprit_task_id: string | null }>(w.db, "SELECT culprit_task_id FROM batches WHERE id='suite'").culprit_task_id, null);
  assert.deepEqual({ ...one<object>(w.db, "SELECT state, task_ids FROM ideas WHERE id='mine'") }, { state: 'new', task_ids: '[]' });
  assert.deepEqual(naming(w.db, first.task), []);
});

test('made-up usage figures older than 8 days go, and a real provider\'s stay', async (t) => {
  const w = await world(t);
  insert(w.db, 'providers', { id: 'real', kind: 'claude-code', name: 'Claude', created_at: w.now() });
  for (const provider of ['sample-ai', 'real']) {
    for (const age of [9 * DAY, 7 * DAY]) insert(w.db, 'limit_samples', { provider_id: provider, window: 'week', used_pct: 40, at: w.now() - age });
  }
  const old = () => all<{ provider_id: string }>(w.db, "SELECT provider_id FROM limit_samples WHERE at < ? AND used_pct=40 AND resets_at IS NULL ORDER BY provider_id, at", w.now() - 6 * DAY).map((r) => r.provider_id);
  w.turn();
  assert.deepEqual(old(), ['real', 'real', 'sample-ai']);
  assert.equal(one<{ n: number }>(w.db, "SELECT count(*) AS n FROM limit_samples WHERE provider_id='sample-ai' AND at < ?", w.now() - 8 * DAY).n, 0);
});

test('the old line that no new idea would come goes when the next idea arrives', async (t) => {
  const w = await world(t);
  w.turn(IDEA_COUNT);
  insert(w.db, 'events', { id: 'done', at: w.now(), project_id: LIVE, actor_kind: 'system', kind: 'moved', text_code: 'sample_ideas_done' });
  const there = () => all(w.db, "SELECT 1 FROM events WHERE text_code='sample_ideas_done'").length;
  w.turn();
  assert.equal(there(), 1, 'no idea came, so the line stays');
  end(w, ideas(w.db)[0].task);
  w.turn();
  assert.equal(ideas(w.db).at(-1)!.id, 'sample-live-idea-13');
  assert.equal(there(), 0);
});

test('a task of a real project is refused, and nothing changes', async (t) => {
  const w = await world(t);
  insert(w.db, 'projects', { id: 'own', key: 'OW', name: 'Own project', created_at: w.now() });
  insert(w.db, 'tasks', { id: 'OW-1', project_id: 'own', seq: 1, title: 'A task', stage_since: w.now(), created_at: w.now(), updated_at: w.now() });
  insert(w.db, 'events', { id: 'own-event', at: w.now(), project_id: 'own', task_id: 'OW-1', actor_kind: 'system', kind: 'moved' });
  const before = dump(w.db);
  assert.equal(removeSampleTask(w.db, 'OW-1'), null);
  assert.equal(removeSampleTask(w.db, 'PN-999'), null);
  assert.deepEqual(dump(w.db), before);
});
