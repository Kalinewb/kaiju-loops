// A merge stores 'conflict' for every change it sends back. The stuck check tells the three kinds apart by the merge
// result, so only the same kind twice is "the same failure": on the card, in the task's detail and in the lead's prompt.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { MergeResult } from '../shared/runner-api.ts';
import { buildLeadPrompt } from '../server/engine/roles/lead-prompt.ts';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { T0, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;
const CLASH: MergeResult = { outcome: 'conflict', files: ['src/theirs.txt'], base: 'origin/main', detail: 'Sent back.' };
const CHECKS: MergeResult = { ...CLASH, why: 'checks', failed: { cmd: 'npm test', exit: 1, output_tail: 'one failed' } };
const TAKEN_OUT: MergeResult = { ...CLASH, why: 'taken_out' };

/** One attempt on task N-1: its stored fail code and its merge jobs' results (none means no merge job). */
interface Try { code?: string | null; results?: unknown[] }
const sent = (...results: unknown[]): Try => ({ results });

async function world(t: TestContext) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("UPDATE tasks SET stage='ready', stage_since=? WHERE id='N-1'").run(NOW - 1000);
  const tries = (...list: Try[]) => list.forEach((a, k) => {
    const n = k + 1;
    const code = a.code === undefined ? 'conflict' : a.code;
    s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,'N-1',?,?,?,'conflict',1,?)")
      .run(`a${n}`, n, T0 + n, T0 + n + 1, code);
    (a.results ?? []).forEach((result, j) => s.db.prepare("INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, state, created_at, result) VALUES (?,'merge','N-1',?,'p1','done',?,?)")
      .run(`a${n}-m${j}`, `a${n}`, T0 + n * 10 + j, typeof result === 'string' ? result : JSON.stringify(result)));
  });
  /** What the three places say: the card's and the detail's words, and the lead's `stuck` field. */
  const read = async () => {
    const now = await s.call('GET', `/api/now?since=${DAY}`);
    assert.equal(now.status, 200, JSON.stringify(now.json));
    const detail = await s.call('GET', '/api/tasks/N-1');
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    const prompt = buildLeadPrompt(s.db, 'p1', NOW)!;
    const lead = (JSON.parse(prompt.slice(prompt.indexOf('[\n'))) as { id: string; stuck: unknown }[]).find((x) => x.id === 'N-1')!;
    const onBoard = (now.json as NowAnswer).cards.find((c) => c.id === 'N-1');
    return {
      card: onBoard ? onBoard.stuck ?? null : 'no card',
      detail: (detail.json as TaskDetail).stuck ?? null,
      lead: lead.stuck,
    };
  };
  return { db: s.db, tries, read };
}

const NOT_STUCK = { card: null, detail: null, lead: null };
function stuck(fail: string, times = 2) {
  const w = words('stuck_same_failure', { times, fail });
  const said = { tech: w.tech, plain: w.plain };
  return { card: said, detail: said, lead: { code: 'stuck_same_failure', times, fail } };
}

test('two different kinds in a row are not the same failure', async (t) => {
  for (const [first, second] of [[CLASH, CHECKS], [CHECKS, TAKEN_OUT], [TAKEN_OUT, CLASH]]) {
    const w = await world(t);
    w.tries(sent(first), sent(second));
    assert.deepEqual(await w.read(), NOT_STUCK, `${first.why ?? 'clash'} then ${second.why ?? 'clash'}`);
  }
});

test('two of the same kind in a row are stuck', async (t) => {
  for (const [result, fail] of [[CLASH, 'conflict'], [CHECKS, 'conflict_checks'], [TAKEN_OUT, 'conflict_taken_out']] as const) {
    const w = await world(t);
    w.tries(sent(result), sent(result));
    assert.deepEqual(await w.read(), stuck(fail));
  }
});

test('no merge job, or a result from before the kinds were recorded, is a plain clash', async (t) => {
  const w = await world(t);
  w.tries({}, sent(CLASH));
  assert.deepEqual(await w.read(), stuck('conflict'));
});

test('a result of the wrong shape, or one that cannot be read, does not throw and is a plain clash', async (t) => {
  for (const damaged of ['[]', '"gone"', '{"why":{"a":1}}', '{"why":']) {
    const w = await world(t);
    w.db.exec('PRAGMA ignore_check_constraints=ON'); // the table refuses unreadable text; a damaged file can still hold it
    w.tries(sent(damaged), sent(CLASH));
    assert.deepEqual(await w.read(), stuck('conflict'), damaged);
  }
});

test('a missing or other fail code is judged as stored', async (t) => {
  for (const code of [null, '']) {
    const w = await world(t);
    w.tries({ code }, { code });
    assert.deepEqual(await w.read(), NOT_STUCK, `code ${JSON.stringify(code)}`);
  }
  const w = await world(t);
  w.tries({ code: 'checks_failed', results: [CHECKS] }, { code: 'checks_failed' });
  assert.deepEqual(await w.read(), stuck('checks_failed'));
});

test('the limit on hours in a stage still works for a task with mixed kinds', async (t) => {
  const w = await world(t);
  w.tries(sent(CLASH), sent(CHECKS));
  w.db.prepare("UPDATE tasks SET stage='building', stage_since=? WHERE id='N-1'").run(NOW - 5 * 60 * 60_000);
  const said = words('stuck_long_stage', { stage: 'building', hours: 5 });
  const got = await w.read();
  assert.deepEqual(got.card, { tech: said.tech, plain: said.plain });
  assert.deepEqual(got.detail, got.card);
  assert.deepEqual(got.lead, { code: 'stuck_long_stage', stage: 'building', hours: 5 });
});

test('the try limit still counts mixed kinds: the third change sent back puts the task on hold', async (t) => {
  const w = await world(t);
  w.tries(sent(CLASH), sent(CHECKS));
  w.db.prepare("UPDATE loops SET max_attempts=3 WHERE id='p1'").run();
  w.db.prepare("UPDATE tasks SET stage='merging', attempts_count=2 WHERE id='N-1'").run();
  w.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a3','N-1',3,?)").run(T0 + 30);
  const ctx = makeCtx(w.db, clock(NOW));
  inTransaction(ctx, (ob) => applyEvent(ctx, ob, 'N-1', { type: 'merge_done', result: TAKEN_OUT }));
  assert.equal(one<{ stage: string }>(w.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'held');
  assert.deepEqual(await w.read(), { ...NOT_STUCK, card: 'no card' }, 'a task with an open question has no card, and is not stuck');
});
