// GET /api/ask?q=waiting: every waiting task, grouped by its real reason. Reads only. The same reason is on the board.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { BAD_QUESTION } from '../server/routes/ask.ts';
import { BAD_SINCE } from '../server/routes/now.ts';
import { setPhase } from '../server/engine/apply.ts';
import { waitingLead } from '../shared/ask.ts';
import type { AskAnswer, AskGroup } from '../shared/ask.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { PhaseName } from '../shared/flow.ts';
import type { WordParams } from '../shared/words.ts';
import { T0, addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';
import type { SeedOptions } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;
const DAY = T0 - 10 * 60 * MIN;

async function server(t: { after: (f: () => void) => void }, o: SeedOptions | null = {}) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  let machine = '';
  if (o) {
    machine = joinMachine(s.db).machine_id;
    s.db.prepare('UPDATE machines SET engineer_slots=4').run();
    seedProject(s.db, machine, o);
    s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  }
  const ask = async (q = 'waiting'): Promise<AskAnswer> => {
    const r = await s.call('GET', `/api/ask?q=${q}&since=${DAY}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const board = async (): Promise<NowAnswer> => (await s.call('GET', `/api/now?since=${DAY}`)).json;
  /** Another project of the same machine, with its loop in `state` and its setup `setup`. */
  const project = (id: string, key: string, name: string, state: string | null = 'running', setupState = 'ready') => {
    s.db.prepare('INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at, setup_state) VALUES (?,?,?,NULL,?,?,?,?)')
      .run(id, key, name, machine, 'development', T0, setupState);
    if (state) s.db.prepare('INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES (?,?,3,2)').run(id, state);
  };
  /** A task of another project (addTask always uses p1). */
  const other = (project: string, id: string, seq: number, o: { stage?: string } = {}) => {
    addTask(s.db, id, 100 + seq, o); s.db.prepare('UPDATE tasks SET project_id=?, seq=? WHERE id=?').run(project, seq, id);
  };
  return { ...s, ask, board, project, other };
}

const set = (db: DatabaseSync, id: string, values: Record<string, string | number | null>) =>
  db.prepare(`UPDATE tasks SET ${Object.keys(values).map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...Object.values(values), id);
/** An open phase with the cause `code` recorded from `params`, begun `minutesAgo`. */
const wait = (db: DatabaseSync, id: string, name: PhaseName, code: string, minutesAgo: number, params: WordParams = {}, project = 'p1') =>
  setPhase(db, { id, project_id: project }, { phase: name, cause: { code, params } }, NOW - minutesAgo * MIN);
/** An open phase with no cause: work under way. */
const underWay = (db: DatabaseSync, id: string, name: PhaseName, minutesAgo: number) =>
  setPhase(db, { id, project_id: 'p1' }, { phase: name }, NOW - minutesAgo * MIN);
const total = (a: AskAnswer) => a.groups.reduce((n, g) => n + g.count, 0);
const find = (a: AskAnswer, re: RegExp, project?: string | null) => a.groups.find((g) => re.test(g.text.plain) && (project === undefined || g.projectName === project));
const ids = (g: AskGroup | undefined) => g?.tasks.map((x) => x.id);

test('it needs a login, and a read-only token may ask', async (t) => {
  const s = setup(); t.after(s.close);
  assert.equal((await s.call('GET', `/api/ask?q=waiting&since=${DAY}`)).status, 401);
  const read = await s.makeToken('read');
  const r = await s.withToken(read, 'GET', `/api/ask?q=waiting&since=${DAY}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.q, 'waiting');
});

test('an unknown question and a missing or invalid time get plain 400s', async (t) => {
  const s = await server(t, null);
  for (const q of ['', 'q=', 'q=merged', 'q=WAITING', 'q=waiting%20', 'q=drop%20table']) {
    const r = await s.call('GET', `/api/ask?${q}${q ? '&' : ''}since=${DAY}`);
    assert.equal(r.status, 400, q);
    assert.equal(r.json.error, BAD_QUESTION);
  }
  for (const bad of ['', '&since=', '&since=yesterday', '&since=-5', '&since=1.5', '&since=99999999999999999999', '&since=2026-12-20']) {
    const r = await s.call('GET', `/api/ask?q=waiting${bad}`);
    assert.equal(r.status, 400, bad);
    assert.equal(r.json.error, BAD_SINCE);
  }
  assert.doesNotMatch(BAD_QUESTION, /\b(oracle|gate|lane|runner|q=)\b/i);
});

test('a ready task of a stopped loop is explained by the loop, in the answer and on its card', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1, { title: 'Now playing' }); addTask(s.db, 'N-2', 2);
  const reason = { code: 'loop_stopped_owner', tech: 'stopped by the owner', plain: 'Stopped by you. Start it when you want it to go on.' };
  s.db.prepare("UPDATE loops SET state='stopped', state_reason_code=?, state_reason_tech=?, state_reason_plain=? WHERE project_id='p1'").run(reason.code, reason.tech, reason.plain);
  const a = await s.ask();
  assert.equal(a.groups.length, 1);
  assert.deepEqual([a.groups[0].text, a.groups[0].projectName, a.groups[0].count], [{ tech: reason.tech, plain: reason.plain }, 'Notch', 2]);
  assert.deepEqual(ids(a.groups[0]), ['N-1', 'N-2']);
  assert.ok(!/its turn/.test(JSON.stringify(a)), 'the loop is the reason, not the turn');
  const cards = (await s.board()).cards;
  assert.equal(cards.length, 2);
  for (const c of cards) {
    assert.equal(c.status.plain, `${reason.plain} For 1 hour so far.`);
    assert.equal(c.status.tech, `${reason.tech} · for 1 h 0 min`);
  }
});

test('a stopped loop with no recorded reason is ready to start; a stopping loop and unfinished setup have their own reasons', async (t) => {
  const s = await server(t);
  s.project('p2', 'M', 'Mill', 'stopped', 'ready');
  s.project('p3', 'K', 'Kiln', 'setting_up', 'setting_up');
  s.db.prepare("UPDATE loops SET state='stopping' WHERE project_id='p1'").run();
  addTask(s.db, 'N-1', 1); s.other('p2', 'M-1', 1); s.other('p3', 'K-1', 1);
  const a = await s.ask();
  assert.equal(a.groups.length, 3);
  assert.equal(find(a, /^Stopping: it finishes/)?.projectName, 'Notch');
  assert.equal(find(a, /^Stopped: ready to start\./)?.projectName, 'Mill');
  assert.equal(find(a, /^Being set up\./)?.projectName, 'Kiln');
  const status = Object.fromEntries((await s.board()).cards.map((c) => [c.id, c.status.plain]));
  assert.match(status['N-1'], /^Stopping: it finishes the tasks it has already started/);
  assert.equal(status['M-1'], 'Stopped: ready to start. For 1 hour so far.');
  assert.match(status['K-1'], /^Being set up\. Finish the setup, then start it\./);
});

test('a loop that runs leaves its tasks to the usual reasons, and its cards as they were', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1);
  const a = await s.ask();
  assert.deepEqual(a.groups.map((g) => g.text.plain), ['Waiting for its turn.']);
  assert.equal((await s.board()).cards[0].status.plain, 'Waiting for its turn. For 1 hour so far.');
});

test('two projects with the same cause stay apart', async (t) => {
  const s = await server(t);
  s.project('p2', 'M', 'Mill');
  addTask(s.db, 'N-1', 1); addTask(s.db, 'N-2', 2); s.other('p2', 'M-1', 1);
  for (const [id, p] of [['N-1', 'p1'], ['N-2', 'p1'], ['M-1', 'p2']] as const) wait(s.db, id, 'waiting_slot', 'waiting_slot', 5, { busy: 2, max: 2 }, p);
  const a = await s.ask();
  assert.deepEqual(a.groups.map((g) => [g.projectName, g.count, g.text.plain]), [
    ['Notch', 2, 'Waiting for a free engineer: all 2 are busy.'], ['Mill', 1, 'Waiting for a free engineer: all 2 are busy.'],
  ]);
});

test('waiting for the turn, the tests or the reviewer is grouped by code with the standard words, whatever the place', async (t) => {
  const s = await server(t);
  ['tests', 'tests', 'tests', 'review', 'review', 'ready', 'ready'].forEach((stage, i) => addTask(s.db, `N-${i + 1}`, i + 1, { stage }));
  wait(s.db, 'N-1', 'waiting_tests', 'waiting_tests', 9, { ahead: 1, minutes: 4 });
  wait(s.db, 'N-2', 'waiting_tests', 'waiting_tests', 8, { ahead: 3, minutes: 12 });
  wait(s.db, 'N-3', 'waiting_tests', 'waiting_tests', 7);
  wait(s.db, 'N-4', 'waiting_review', 'waiting_review', 5, { ahead: 2 });
  wait(s.db, 'N-5', 'waiting_review', 'waiting_review', 4, { ahead: 6 });
  wait(s.db, 'N-6', 'waiting_start', 'waiting_start', 3, { ahead: 2 });
  // N-7: ready with no open phase at all.
  const a = await s.ask();
  assert.deepEqual(a.groups.map((g) => [g.count, g.text.plain]), [
    [3, 'Waiting for the tests to start.'], [2, 'Waiting for its turn.'], [2, 'Waiting for the reviewer.'],
  ], 'the same size: the group that has waited longest first');
  assert.deepEqual(a.groups.map((g) => g.text.tech), ['waiting for the tests', 'waiting to start', 'waiting for the reviewer']);
  assert.deepEqual(ids(a.groups[1]), ['N-7', 'N-6'], 'no phase counts as waiting for its turn, since it became ready');
});

test('every other cause is grouped by its recorded text, and the recorded text is shown', async (t) => {
  const s = await server(t);
  [1, 2, 3, 4].forEach((i) => addTask(s.db, `N-${i}`, i));
  wait(s.db, 'N-1', 'waiting_overlap', 'waiting_overlap', 5, { other: 'N-9', otherTitle: 'The bar', files: 'a.ts' });
  wait(s.db, 'N-2', 'waiting_overlap', 'waiting_overlap', 6, { other: 'N-9', otherTitle: 'The bar', files: 'b.ts' });
  wait(s.db, 'N-3', 'waiting_overlap', 'waiting_overlap', 7, { other: 'N-8', otherTitle: 'The foot' });
  wait(s.db, 'N-4', 'waiting_limit', 'waiting_limit', 8, { until: '14:10' });
  const a = await s.ask();
  assert.equal(a.groups.length, 3);
  const bar = find(a, /"The bar"/);
  assert.deepEqual([bar?.count, ids(bar)], [2, ['N-2', 'N-1']], 'the same words with other files are one reason, longest wait first');
  assert.equal(a.groups[0], bar, 'the largest group is first');
  assert.equal(find(a, /"The foot"/)?.count, 1);
  assert.equal(find(a, /usage limit to reset at 14:10/)?.count, 1);
  assert.equal(total(a), 4);
});

test('the tasks the owner keeps are one group over all projects', async (t) => {
  const s = await server(t);
  s.project('p2', 'M', 'Mill', 'stopped');
  addTask(s.db, 'N-1', 1); addTask(s.db, 'N-2', 2); s.other('p2', 'M-1', 1); s.other('p2', 'M-2', 2);
  set(s.db, 'N-1', { assignee_owner: 1 }); set(s.db, 'M-1', { assignee_owner: 1 });
  const a = await s.ask();
  const owner = find(a, /^You said you will do this yourself/);
  assert.ok(owner);
  assert.deepEqual([owner.projectName, owner.count, owner.tasks.map((x) => x.projectName).sort()], [null, 2, ['Mill', 'Notch']]);
  assert.equal(owner.text.tech, 'assigned to the owner: the loop leaves it alone');
  assert.deepEqual(a.groups.filter((g) => g !== owner).map((g) => [g.projectName, ids(g)]).sort(), [['Mill', ['M-2']], ['Notch', ['N-2']]]);
  // The card says the same thing, also for the task of the stopped loop.
  const card = (await s.board()).cards.find((c) => c.id === 'M-1')!;
  assert.match(card.status.plain, /^You said you will do this yourself/);
});

test('a stopped triage task with a recorded wait is listed; work under way and triage with no cause are not', async (t) => {
  const s = await server(t);
  ['triage', 'triage', 'building', 'building', 'tests', 'review', 'merging', 'held', 'dropped', 'merged'].forEach((stage, i) => addTask(s.db, `N-${i + 1}`, i + 1, { stage }));
  wait(s.db, 'N-1', 'waiting_start', 'waiting_triage', 30, { reason: 'The answer could not be used.' }); // triage, with a cause
  underWay(s.db, 'N-3', 'building', 20);                                                                   // under way: no cause
  wait(s.db, 'N-4', 'building', 'waiting_limit', 10, { until: '14:10' });                                  // under way, but waiting for the limit
  underWay(s.db, 'N-5', 'tests', 3); underWay(s.db, 'N-6', 'review', 3); underWay(s.db, 'N-7', 'merging', 3);
  const a = await s.ask();
  const listed = a.groups.flatMap((g) => g.tasks.map((x) => x.id)).sort();
  assert.deepEqual(listed, ['N-1', 'N-4', 'N-8'], 'triage with a cause, a building one that waits for a limit, and the held one');
  // The loop stops: the triage task is explained by the loop, the held one by being held, the limit stays.
  s.db.prepare("UPDATE loops SET state='stopped'").run();
  const b = await s.ask();
  assert.deepEqual(ids(find(b, /^Stopped: ready to start\./)), ['N-1']);
  assert.ok(find(b, /^On hold until you answer or decide\./));
  assert.ok(find(b, /usage limit/), 'work under way keeps its own recorded cause');
});

test('a held task with no recorded cause uses the held words', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1, { stage: 'held' });
  const a = await s.ask();
  assert.deepEqual(a.groups.map((g) => [g.count, g.text.tech, g.text.plain]), [[1, 'held', 'On hold until you answer or decide. Nothing runs on it meanwhile.']]);
});

test('with more than 20 tasks the counts still add up to the lead, and each group lists the 20 longest waits', async (t) => {
  const s = await server(t);
  for (let i = 1; i <= 27; i++) { addTask(s.db, `N-${i}`, i, { title: `Task ${i}` }); wait(s.db, `N-${i}`, 'waiting_start', 'waiting_start', i); }
  s.project('p2', 'M', 'Mill');
  for (let i = 1; i <= 4; i++) { s.other('p2', `M-${i}`, i); wait(s.db, `M-${i}`, 'waiting_slot', 'waiting_slot', 2, { busy: 2, max: 2 }, 'p2'); }
  const a = await s.ask();
  assert.equal(total(a), 31);
  assert.equal(a.lead.plain, '31 tasks are waiting.');
  const notch = a.groups[0];
  assert.deepEqual([notch.projectName, notch.count, notch.taskCount, notch.tasks.length], ['Notch', 27, 27, 20]);
  assert.equal(notch.tasks[0].id, 'N-27', 'the longest wait first');
  assert.ok(notch.tasks.every((x, i, list) => i === 0 || list[i - 1].at <= x.at));
  assert.equal(notch.tasks[0].at, NOW - 27 * MIN, 'at is when the wait began');
  assert.deepEqual([a.groups[1].projectName, a.groups[1].count, a.groups[1].tasks.length], ['Mill', 4, 4]);
  for (const g of a.groups) assert.equal(g.count, g.taskCount);
});

test('groups come largest first, then the longest waiting', async (t) => {
  const s = await server(t);
  [1, 2, 3, 4, 5].forEach((i) => addTask(s.db, `N-${i}`, i));
  wait(s.db, 'N-1', 'waiting_slot', 'waiting_slot', 3, { busy: 1, max: 1 });
  wait(s.db, 'N-2', 'waiting_limit', 'waiting_limit', 50, { until: '14:10' });
  wait(s.db, 'N-3', 'waiting_deps', 'waiting_deps', 40, { deps: 'N-9', count: 1 });
  wait(s.db, 'N-4', 'waiting_deps', 'waiting_deps', 2, { deps: 'N-9', count: 1 });
  wait(s.db, 'N-5', 'waiting_deps', 'waiting_deps', 1, { deps: 'N-9', count: 1 });
  const a = await s.ask();
  assert.deepEqual(a.groups.map((g) => [g.count, ids(g)]), [[3, ['N-3', 'N-4', 'N-5']], [1, ['N-2']], [1, ['N-1']]]);
});

test('the lead says how many wait, in both wordings, and with none says why nobody is at work', async (t) => {
  const s = await server(t);
  assert.deepEqual((await s.ask()).lead, { tech: 'nothing waiting · no ready task in a running loop', plain: 'Nothing is waiting. No task is ready to be built.' });
  s.db.prepare("UPDATE loops SET state='stopped'").run();
  assert.match((await s.ask()).lead.plain, /^Nothing is waiting\. No loop is running\./);
  addTask(s.db, 'N-1', 1);
  assert.deepEqual((await s.ask()).lead, { tech: '1 task waiting', plain: '1 task is waiting.' });
  addTask(s.db, 'N-2', 2);
  assert.deepEqual((await s.ask()).lead, { tech: '2 tasks waiting', plain: '2 tasks are waiting.' });
  assert.deepEqual(waitingLead(11), { tech: '11 tasks waiting', plain: '11 tasks are waiting.' });
});

test('with none waiting and somebody at work, the lead does not explain an idleness that is not there', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1, { stage: 'building' }); underWay(s.db, 'N-1', 'building', 4);
  assert.deepEqual((await s.ask()).lead, { tech: 'nothing waiting', plain: 'Nothing is waiting.' });
});

test('no group has an empty wording in either mode, even for a cause code from a newer version', async (t) => {
  const s = await server(t);
  ['ready', 'ready', 'building', 'held', 'triage'].forEach((stage, i) => addTask(s.db, `N-${i + 1}`, i + 1, { stage }));
  wait(s.db, 'N-1', 'waiting_limit', 'from_the_future', 5);
  wait(s.db, 'N-3', 'building', 'waiting_retry', 5, { until: '14:10' });
  set(s.db, 'N-2', { assignee_owner: 1 });
  wait(s.db, 'N-5', 'waiting_start', 'triage_stopped', 5, { n: 3 });
  const a = await s.ask();
  assert.equal(total(a), 5);
  for (const g of a.groups) {
    assert.ok(g.text.tech.trim() && g.text.plain.trim(), JSON.stringify(g));
    assert.ok(g.tasks.every((x) => x.id && x.title && x.projectName && x.at > 0));
  }
  assert.ok(find(a, /Switch to Advanced mode/), 'an unknown code still gets a plain text');
});

test('asking adds no line to the changes table and writes nothing', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-1', 1); addTask(s.db, 'N-2', 2, { stage: 'held' });
  const count = () => one<{ n: number }>(s.db, 'SELECT COUNT(*) AS n FROM changes').n;
  const snapshot = () => JSON.stringify([all(s.db, 'SELECT * FROM tasks'), all(s.db, 'SELECT * FROM phases'), all(s.db, 'SELECT * FROM loops'), all(s.db, 'SELECT * FROM events')]);
  const [lines, before] = [count(), snapshot()];
  await s.ask(); await s.ask();
  assert.equal(count(), lines);
  assert.equal(snapshot(), before);
});
