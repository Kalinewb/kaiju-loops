// GET /api/now: the cards in their order, what each says in both wordings, the red main line, the figures with their
// causes and the team's moves.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { BAD_SINCE, MOVES_MAX } from '../server/routes/now.ts';
import { setPhase } from '../server/engine/apply.ts';
import { boardColumns } from '../shared/board.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Words } from '../shared/api.ts';
import type { PhaseName } from '../shared/flow.ts';
import type { WordParams } from '../shared/words.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import type { SeedOptions } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;
/** The reader's midnight. */
const DAY = T0 - 10 * 60 * MIN;

async function server(t: { after: (f: () => void) => void }, o: SeedOptions | null = {}) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  if (o) {
    const machine = joinMachine(s.db);
    s.db.prepare('UPDATE machines SET engineer_slots=4').run();
    seedProject(s.db, machine.machine_id, o);
    s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  }
  const now = async (since: number | string = DAY): Promise<NowAnswer> => {
    const r = await s.call('GET', `/api/now?since=${since}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  return { ...s, now };
}

const set = (db: DatabaseSync, id: string, values: Record<string, string | number | null>) =>
  db.prepare(`UPDATE tasks SET ${Object.keys(values).map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...Object.values(values), id);
const phase = (db: DatabaseSync, id: string, name: PhaseName, minutesAgo: number, cause?: WordParams) =>
  setPhase(db, { id, project_id: 'p1' }, { phase: name, ...(cause && { cause: { code: name, params: cause } }) }, NOW - minutesAgo * MIN);
const attempt = (db: DatabaseSync, id: string, n: number, fail: [string, string, string] | null, ended = true) =>
  db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, fail_code, fail_tech, fail_plain) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(`${id}-a${n}`, id, n, T0, ended ? T0 + n : null, ended ? (fail ? 'checks_failed' : 'merged') : null, ...(fail ?? [null, null, null]));
const ids = (a: NowAnswer) => Object.fromEntries(boardColumns(a.cards, a.since).map((c) => [c.key, c.cards.map((x) => x.id)]));
const status = (a: NowAnswer, id: string) => a.cards.find((c) => c.id === id)!.status;
const both = (w: Words, what: string) => { assert.ok(w.tech.trim(), `${what}: no technical wording`); assert.ok(w.plain.trim(), `${what}: no plain wording`); };

test('it needs a login', async (t) => {
  const s = setup(); t.after(s.close);
  assert.equal((await s.call('GET', `/api/now?since=${DAY}`)).status, 401);
});

test('a start of the day that is missing or is not a time is refused in plain words', async (t) => {
  const s = await server(t, null);
  for (const bad of ['', '?since=', '?since=yesterday', '?since=-5', '?since=1.5', '?since=99999999999999999999', '?since=2026-12-20']) {
    const r = await s.call('GET', `/api/now${bad}`);
    assert.equal(r.status, 400, bad);
    assert.equal(r.json.error, BAD_SINCE);
  }
});

test('without a project everything is empty, and nobody at work still has a cause', async (t) => {
  const s = await server(t, null);
  const a = await s.now();
  assert.deepEqual([a.projects, a.since, a.cards, a.red, a.moves], [0, DAY, [], [], []]);
  assert.deepEqual([a.figures.atWork, a.figures.engineers], [0, 0]);
  assert.match(a.figures.idle.plain, /^No loop is running\./);
});

test('each stage lands in its column; what is not on the board and what merged before today are left out', async (t) => {
  const s = await server(t);
  ['ready', 'building', 'tests', 'review', 'merging', 'triage', 'held', 'dropped', 'merged', 'merged', 'merged'].forEach((stage, i) => addTask(s.db, `N-${i + 1}`, i + 1, { stage }));
  set(s.db, 'N-9', { merged_at: DAY - 1 }); set(s.db, 'N-10', { merged_at: DAY }); set(s.db, 'N-11', { merged_at: DAY + 5 });
  const a = await s.now();
  assert.equal(a.projects, 1);
  assert.deepEqual(ids(a), { ready: ['N-1'], building: ['N-2'], tests: ['N-3'], review: ['N-4', 'N-5'], merged: ['N-11', 'N-10'] });
  assert.equal(a.cards.length, 7);
  assert.equal(a.figures.mergedToday, 2);
  assert.equal(a.cards.find((c) => c.id === 'N-11')!.mergedAt, DAY + 5);
  assert.equal(a.cards[0].projectName, 'Notch');
});

test("ready cards come in the order the engine takes them, the owner's own last", async (t) => {
  const s = await server(t);
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'First goal',1)").run();
  addTask(s.db, 'N-1', 1, { priority: 'low' });
  addTask(s.db, 'N-2', 2, { priority: 'high' });
  addTask(s.db, 'N-3', 3, { priority: 'low' }); set(s.db, 'N-3', { goal_id: 'g1' });
  addTask(s.db, 'N-4', 4, { priority: 'critical' });
  addTask(s.db, 'N-5', 5, { kind: 'repair' });
  addTask(s.db, 'N-6', 6, { priority: 'low' }); set(s.db, 'N-6', { queue_pin: 1 });
  addTask(s.db, 'N-7', 7, { priority: 'critical' }); set(s.db, 'N-7', { assignee_owner: 1 });
  const a = await s.now();
  assert.deepEqual(ids(a).ready, ['N-5', 'N-4', 'N-3', 'N-2', 'N-6', 'N-1', 'N-7']);
  assert.match(status(a, 'N-7').plain, /^You said you will do this yourself/);
});

test('a status says what happens and for how long, in both wordings, without the project or a merge time', async (t) => {
  const s = await server(t);
  ['ready', 'ready', 'building', 'tests', 'tests', 'review', 'merging', 'merged'].forEach((stage, i) => addTask(s.db, `N-${i + 1}`, i + 1, { stage }));
  phase(s.db, 'N-2', 'waiting_overlap', 125, { other: 'N-3', otherTitle: 'The bar', files: 'a.ts' });
  phase(s.db, 'N-3', 'building', 14); attempt(s.db, 'N-3', 1, null, false);
  phase(s.db, 'N-4', 'waiting_tests', 9, { ahead: 3 });
  phase(s.db, 'N-5', 'tests', 1);
  phase(s.db, 'N-6', 'review', 0);
  phase(s.db, 'N-7', 'merging', 60 * 49);
  set(s.db, 'N-8', { merged_at: T0, merged_sha: '0123456789abcdef' });
  const a = await s.now();
  assert.deepEqual(Object.fromEntries(a.cards.map((c) => [c.id, [c.status.tech, c.status.plain]])), {
    // No phase yet: it waits for its turn since it became ready.
    'N-1': ['waiting to start · for 1 h 0 min', 'Waiting for its turn. For 1 hour so far.'],
    'N-2': ['overlaps N-3 on a.ts · for 2 h 5 min', 'Waiting because "The bar" is changing the same part of the project. For 2 hours so far.'],
    'N-3': ['building · attempt 1 · 14 min', 'Being built for 14 minutes.'],
    'N-4': ['waiting for the tests · 3 ahead · for 9 min', 'Waiting for the tests to start: 3 runs are ahead of it. For 9 minutes so far.'],
    'N-5': ['tests running · 1 min', 'The tests have been running for 1 minute.'],
    'N-6': ['in review · 0 min', 'With the reviewer for less than a minute.'],
    'N-7': ['merging · 2 d 1 h', 'Being merged into the main line for 2 days.'],
    'N-8': ['merged 0123456789ab', 'Now part of the project.'],
  });
  for (const c of a.cards) for (const text of [c.status.tech, c.status.plain]) {
    assert.equal(text.includes('Notch'), false, text);
    if (c.stage === 'merged') assert.doesNotMatch(text, /\d\d:\d\d/);
  }
});

test('the problem is the failure of the last ended attempt, and a merged task has none', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1, { stage: 'tests' }); addTask(s.db, 'N-2', 2, { stage: 'merged' }); addTask(s.db, 'N-3', 3);
  set(s.db, 'N-2', { merged_at: T0 });
  attempt(s.db, 'N-1', 1, ['checks_failed', 'old', 'Old.']);
  attempt(s.db, 'N-1', 2, ['checks_failed', 'Attempt 2 failed: npm test (exit 1)', 'Attempt 2 did not pass.']);
  attempt(s.db, 'N-1', 3, null, false);
  attempt(s.db, 'N-2', 1, ['checks_failed', 'x', 'X.']);
  const a = await s.now();
  assert.deepEqual(Object.fromEntries(a.cards.map((c) => [c.id, c.problem])), {
    'N-1': { tech: 'Attempt 2 failed: npm test (exit 1)', plain: 'Attempt 2 did not pass.' }, 'N-2': undefined, 'N-3': undefined,
  });
});

test('a red main line shows its recorded text, and why names the repair', async (t) => {
  const s = await server(t);
  assert.deepEqual((await s.now()).red, []);
  s.db.prepare("UPDATE projects SET red_since=?, red_code='red_main_development', red_tech='main line red: npm test', red_plain='Notch: the tests fail.'").run(NOW - 180 * MIN);
  const [without] = (await s.now()).red;
  assert.deepEqual([without.projectName, without.status], ['Notch', { tech: 'main line red: npm test', plain: 'Notch: the tests fail.' }]);
  assert.deepEqual(without.why, { tech: 'red for 3 h 0 min · no open repair task', plain: 'The tests on the main line have been failing for 3 hours. There is no task to repair it yet.' });
  addTask(s.db, 'N-9', 9, { kind: 'repair', title: 'Make the tests pass again' });
  const [repair] = (await s.now()).red;
  assert.match(repair.why.tech, /repair N-9$/);
  assert.match(repair.why.plain, /The task "Make the tests pass again" is there to repair it\.$/);
  // A project marked red without a text still says what is wrong.
  s.db.prepare('UPDATE projects SET red_code=NULL, red_tech=NULL, red_plain=NULL').run();
  assert.match((await s.now()).red[0].status.plain, /^Notch: the tests fail on its main line\./);
});

test('engineers: at work and in total, for running loops only, never more than the machine has room for', async (t) => {
  const s = await server(t, { engineersMax: 3 });
  addTask(s.db, 'N-1', 1, { stage: 'building' }); addTask(s.db, 'N-2', 2, { stage: 'review' }); addTask(s.db, 'N-3', 3, { stage: 'tests' });
  addTask(s.db, 'N-4', 4, { stage: 'review' }); phase(s.db, 'N-4', 'waiting_limit', 5, { until: '14:10' });
  const f = (await s.now()).figures;
  assert.deepEqual([f.atWork, f.engineers], [2, 3], 'a review that waits for a limit is not work');
  both(f.idle, 'idle');
  s.db.prepare('UPDATE machines SET engineer_slots=1').run();
  assert.equal((await s.now()).figures.engineers, 1);
  s.db.prepare("UPDATE loops SET state='stopped'").run();
  const stopped = (await s.now()).figures;
  assert.deepEqual([stopped.atWork, stopped.engineers], [0, 0]);
  assert.match(stopped.idle.plain, /^No loop is running\./);
  s.db.prepare("UPDATE loops SET state='stopping'").run();
  assert.match((await s.now()).figures.idle.plain, /finishes the tasks it has already started/);
});

test('nobody at work: nothing ready, or what the next ready task waits for', async (t) => {
  const s = await server(t);
  assert.deepEqual((await s.now()).figures.idle, { tech: 'no ready task in a running loop', plain: 'No task is ready to be built.' });
  addTask(s.db, 'N-1', 1); set(s.db, 'N-1', { assignee_owner: 1 });
  assert.equal((await s.now()).figures.idle.plain, 'No task is ready to be built.', 'a task the owner keeps is not for the loop to take');
  addTask(s.db, 'N-2', 2, { priority: 'low' }); phase(s.db, 'N-2', 'waiting_deps', 50, { deps: 'N-1', count: 1 });
  addTask(s.db, 'N-3', 3, { priority: 'high' }); phase(s.db, 'N-3', 'waiting_limit', 5, { until: '14:10', window: 'week' });
  assert.deepEqual((await s.now()).figures.idle, { tech: 'provider limit (week) until 14:10', plain: "Waiting for the AI plan's usage limit to reset at 14:10." });
});

test('every wait is counted with the recorded cause of the longest one', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1, { stage: 'tests' }); phase(s.db, 'N-1', 'waiting_tests', 5, { ahead: 1 });
  addTask(s.db, 'N-2', 2, { stage: 'tests' }); phase(s.db, 'N-2', 'waiting_tests', 30, { ahead: 2 });
  addTask(s.db, 'N-3', 3, { stage: 'tests' }); phase(s.db, 'N-3', 'tests', 90);
  addTask(s.db, 'N-4', 4); phase(s.db, 'N-4', 'waiting_slot', 40, { busy: 2, max: 2 });
  addTask(s.db, 'N-5', 5); phase(s.db, 'N-5', 'waiting_overlap', 50, { other: 'N-3' });
  const { figures } = await s.now();
  assert.equal(figures.tests.count, 2);
  assert.deepEqual(figures.tests.cause, { tech: 'waiting for the tests · 2 ahead', plain: 'Waiting for the tests to start: 2 runs are ahead of it.' });
  assert.equal(figures.slot.count, 1);
  assert.deepEqual(figures.slot.cause, { tech: 'no free engineer slot (2 of 2 busy)', plain: 'Waiting for a free engineer: all 2 are busy.' });
});

test('the newest 50 moves, in both wordings, each saying which task it is about', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1, { title: 'Show the battery' });
  const put = s.db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain) VALUES (?,?,'p1',?,'system','moved','x',?,?)");
  for (let i = 1; i <= MOVES_MAX + 3; i++) put.run(`e${i}`, T0 + i, 'N-1', `tech ${i}`, `Plain ${i}.`);
  put.run('last', T0 + 999, null, null, null);
  const { moves } = await s.now();
  assert.equal(moves.length, 50);
  both(moves[0].text, 'a move without a recorded text');
  assert.deepEqual(moves[1], { at: T0 + 53, text: { tech: 'N-1: tech 53', plain: 'Show the battery: Plain 53.' } });
  assert.equal(moves.at(-1)!.at, T0 + 5);
});
