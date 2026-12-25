// A stuck task's plain words say what keeps failing, for each known failure code. Technical words are unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import type { MergeResult } from '../shared/runner-api.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const TODAY = 'Stuck: it failed the same way 3 times in a row.';
const WHY = {
  checks_failed: 'The tests did not pass.',
  build_failed: 'It ended without a usable change.',
  review_blocked: 'The reviewer found problems that must be fixed first.',
  guard_blocked: "It broke one of the project's rules for changes.",
  conflict: 'It clashed with newer work on the main line.',
  conflict_checks: 'The tests did not pass together with newer work on the main line.',
  conflict_taken_out: 'Its change had been taken back out of the project before.',
};

test('each known code says what failed, each differently and without the code', () => {
  for (const [fail, why] of Object.entries(WHY)) {
    const { plain } = words('stuck_same_failure', { times: 3, fail });
    assert.equal(plain, `${TODAY} ${why}`);
    assert.ok(!plain.includes('_'), plain);
    assert.ok(!plain.includes(fail), plain);
  }
  assert.equal(new Set(Object.values(WHY)).size, 7);
});

test('an unknown, empty, numeric, inherited or missing code says only that it keeps failing', () => {
  for (const fail of ['something_new', '', 7, 'constructor', 'toString', '__proto__']) {
    assert.equal(words('stuck_same_failure', { times: 3, fail }).plain, TODAY, String(fail));
  }
  assert.equal(words('stuck_same_failure', { times: 3 }).plain, TODAY);
});

test('the technical wording is unchanged', () => {
  for (const fail of [...Object.keys(WHY), 'something_new', 'constructor']) {
    assert.equal(words('stuck_same_failure', { times: 3, fail }).tech, `stuck: same failure ${fail} 3 times in a row`);
  }
  for (const params of [{ times: 3 }, { times: 3, fail: '' }, { times: 3, fail: 7 }]) {
    assert.equal(words('stuck_same_failure', params).tech, `stuck: same failure ${params.fail === 7 ? '7' : 'unknown'} 3 times in a row`);
  }
});

test('without a count it still says what failed', () => {
  for (const [fail, why] of Object.entries(WHY)) {
    assert.equal(words('stuck_same_failure', { fail }).plain, `Stuck: it failed the same way several times in a row. ${why}`);
  }
});

test('the card on Now and the task detail say that the tests failed with newer work', async (t) => {
  const now = T0 + 60 * 60_000;
  const s = setup({ app: { now: () => now } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("UPDATE tasks SET stage='ready', stage_since=? WHERE id='N-1'").run(now - 1000);
  const result: MergeResult = {
    outcome: 'conflict', files: ['src/theirs.txt'], base: 'origin/main', detail: 'Sent back.',
    why: 'checks', failed: { cmd: 'npm test', exit: 1, output_tail: 'one failed' },
  };
  for (const n of [1, 2]) {
    s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,'N-1',?,?,?,'conflict',1,'conflict')")
      .run(`a${n}`, n, T0 + n, T0 + n + 1);
    s.db.prepare("INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, state, created_at, result) VALUES (?,'merge','N-1',?,'p1','done',?,?)")
      .run(`m${n}`, `a${n}`, T0 + n * 10, JSON.stringify(result));
  }
  const said = `Stuck: it failed the same way 2 times in a row. ${WHY.conflict_checks}`;

  const board = await s.call('GET', `/api/now?since=${T0 - 10 * 60 * 60_000}`);
  assert.equal(board.status, 200, JSON.stringify(board.json));
  assert.equal((board.json as NowAnswer).cards.find((c) => c.id === 'N-1')?.stuck?.plain, said);

  const detail = await s.call('GET', '/api/tasks/N-1');
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  assert.equal((detail.json as TaskDetail).stuck?.plain, said);
});
