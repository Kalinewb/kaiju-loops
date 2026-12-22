// A task's story says when an attempt read the owner's hint: one 'hint_read' line for each build that is sent a hint,
// written where the build job is made (server/engine/apply.ts), with both wordings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { isWordCode, words, WORD_CODES } from '../shared/words.ts';
import type { BuildPayload, ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'test -f built.txt', exit: 1, output_tail: 'no such file' } };

interface EventRow { kind: string; actor_kind: string; actor_id: string | null; text_code: string; text_tech: string; text_plain: string; text_plain_by: string; data: string }

function world(hint: string | null) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  if (hint !== null) s.db.prepare("UPDATE tasks SET hint=? WHERE id='N-1'").run(hint);
  const claim = () => claimWork(ctx, m.machine_id, slots);
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  const lines = () => all<EventRow>(s.db, "SELECT kind, actor_kind, actor_id, text_code, text_tech, text_plain, text_plain_by, data FROM events WHERE task_id='N-1' AND kind='hint_read' ORDER BY at, rowid");
  return { s, c, ctx, m, claim, finish, lines };
}

test('the code exists, and its technical and plain wordings differ, the first naming the attempt and the second free of ids and commands', () => {
  assert.ok(isWordCode('hint_read'));
  assert.ok(WORD_CODES.includes('hint_read'));
  const w = words('hint_read', { n: 2 });
  assert.equal(w.code, 'hint_read');
  assert.notEqual(w.tech, w.plain);
  assert.match(w.tech, /attempt 2/);
  assert.equal(w.plain, 'Your hint was read before attempt 2 started.');
  assert.equal(words('hint_read', {}).plain, 'Your hint was read before this attempt started.');
});

test('a task with a hint gets exactly one hint_read line when its build is claimed, with both wordings and its attempt number', (t) => {
  const w = world('look at the parser first'); t.after(w.s.close);
  assert.equal(w.lines().length, 0, 'nothing before the claim');
  w.c.tick();
  const build = w.claim()!;
  assert.equal(build.payload.kind, 'build');
  assert.equal((build.payload as BuildPayload).task.hint, 'look at the parser first', 'the build was sent the hint');
  const lines = w.lines();
  assert.equal(lines.length, 1);
  const e = lines[0];
  assert.equal(e.actor_kind, 'system'); assert.equal(e.actor_id, null);
  assert.equal(e.text_code, 'hint_read');
  assert.ok(e.text_tech.trim()); assert.ok(e.text_plain.trim());
  assert.notEqual(e.text_tech, e.text_plain);
  assert.equal(e.text_plain_by, 'template');
  assert.match(e.text_tech, /attempt 1/);
  assert.doesNotMatch(e.text_plain, /N-1|npm|claude|sonnet|opus/i);
  const attempt = one<{ n: number }>(w.s.db, "SELECT n FROM attempts WHERE task_id='N-1'").n;
  assert.equal(JSON.parse(e.data).attempt, attempt);
  assert.equal(attempt, 1);
  assert.deepEqual({ ...words('hint_read', { n: attempt }) }, { code: 'hint_read', tech: e.text_tech, plain: e.text_plain });
});

test('the checks job that follows the build writes no hint line', (t) => {
  const w = world('look at the parser first'); t.after(w.s.close);
  w.finish(w.claim()!, BUILD_OK);
  const checks = w.claim()!;
  assert.equal(checks.payload.kind, 'checks');
  assert.equal(w.lines().length, 1, 'only the build wrote one');
});

test('a review job writes no hint line', (t) => {
  const w = world('look at the parser first'); t.after(w.s.close);
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  const next = w.claim()!;
  assert.equal(next.payload.kind, 'review');
  assert.equal(w.lines().length, 1, 'only the build wrote one');
});

test('a task with no hint, an empty one or a blank one gets no hint_read line', (t) => {
  for (const hint of [null, '', '   \n\t ']) {
    const w = world(hint); t.after(w.s.close);
    const build = w.claim()!;
    assert.equal(build.payload.kind, 'build', `hint ${JSON.stringify(hint)}`);
    assert.equal(w.lines().length, 0, `hint ${JSON.stringify(hint)}`);
    w.finish(build, BUILD_OK); w.finish(w.claim()!, CHECKS_FAILED);
    assert.equal(w.claim()!.payload.kind, 'build');
    assert.equal(w.lines().length, 0, `second attempt, hint ${JSON.stringify(hint)}`);
  }
});

test('a hint saved after the claim writes nothing until the next attempt, which writes its own line', (t) => {
  const w = world(null); t.after(w.s.close);
  const first = w.claim()!;
  assert.equal(first.payload.kind, 'build');
  assert.equal(w.lines().length, 0);
  w.c.tick();
  w.s.db.prepare("UPDATE tasks SET hint=? WHERE id='N-1'").run('try the other file');
  assert.equal(w.lines().length, 0, 'saving the hint writes no line, and an attempt already at work does not see it');
  w.finish(first, BUILD_OK);
  const checks = w.claim()!;
  assert.equal(checks.payload.kind, 'checks');
  assert.equal(w.lines().length, 0, 'the same attempt\'s later jobs write none');
  w.finish(checks, CHECKS_FAILED);
  const again = w.claim()!;
  assert.equal(again.payload.kind, 'build');
  assert.equal((again.payload as BuildPayload).attempt.n, 2);
  const lines = w.lines();
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0].data).attempt, 2);
  assert.match(lines[0].text_tech, /attempt 2/);
  assert.match(lines[0].text_plain, /attempt 2/);
});

test('every attempt that is sent the hint writes its own line', (t) => {
  const w = world('look at the parser first'); t.after(w.s.close);
  for (let i = 0; i < 2; i++) { w.finish(w.claim()!, BUILD_OK); w.finish(w.claim()!, CHECKS_FAILED); }
  assert.equal(w.claim()!.payload.kind, 'build');
  assert.deepEqual(w.lines().map((e) => JSON.parse(e.data).attempt), [1, 2, 3]);
  assert.equal(new Set(w.lines().map((e) => e.text_plain)).size, 3, 'each line names its own attempt');
});

test('the open screens are told that the task story changed', (t) => {
  const w = world('look at the parser first'); t.after(w.s.close);
  w.claim();
  assert.ok(w.ctx.seen.some((m) => JSON.stringify(m).includes('events')), 'an events message was published');
});
