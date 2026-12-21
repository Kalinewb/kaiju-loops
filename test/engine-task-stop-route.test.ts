// POST /api/tasks/:id/stop: the owner stops a task. Its jobs end so no machine holds them, its open attempt ends as stopped
// and is not counted, and the task is held with a cause and no question. One Undo line puts it back to ready.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Words } from '../shared/api.ts';
import type { WordCode } from '../shared/words.ts';
import { STOP_REFUSAL_CODES, WAIT_CODES, isWordCode, words } from '../shared/words.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { claimWork } from '../server/engine/claim.ts';
import { heartbeat } from '../server/engine/machines.ts';
import { finishWork } from '../server/engine/report.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const both = (w: Words, what: string) => { assert.ok(w.tech.trim(), `${what}: no technical wording`); assert.ok(w.plain.trim(), `${what}: no plain wording`); };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };

async function world(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  const claim = (): ClaimedJob | null => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const stop = (id = 'N-1') => s.call('POST', `/api/tasks/${id}/stop`);
  const task = () => one<any>(s.db, "SELECT * FROM tasks WHERE id='N-1'");
  const open = () => all<any>(s.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  const beat = (running: string[]) => heartbeat(s.db, m.machine_id, running, c.now, 120_000);
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  /** No task holds the stage 'held' without exactly one open phase, and none holds another stage's phase with it. */
  const everyHeldHasACause = () => {
    for (const row of all<{ id: string; stage: string }>(s.db, 'SELECT id, stage FROM tasks')) {
      const phases = all<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', row.id);
      if (row.stage === 'held') {
        assert.equal(phases.length, 1, `${row.id} is held with ${phases.length} open phases`);
        assert.equal(phases[0].phase, 'held'); assert.ok(phases[0].cause_code && phases[0].cause_tech && phases[0].cause_plain, `${row.id}: a held task needs a cause`);
      } else assert.ok(phases.length <= 1, `${row.id}: more than one open phase`);
    }
  };
  return { ...s, c, ctx, m, claim, stop, task, open, beat, finish, everyHeldHasACause };
}

test('stopping a ready task holds it with a cause in both wordings, asks nobody, and the claim no longer hands it out', async (t) => {
  const w = await world(t);
  assert.equal(one<any>(w.db, "SELECT count(*) AS n FROM phases WHERE task_id='N-1' AND ended_at IS NULL").n, 0);
  const r = await w.stop();
  assert.equal(r.status, 200);
  assert.ok(r.json.changeId);
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.equal(r.json.note.code, 'held_stopped'); both(r.json.note, 'note');
  assert.equal(w.task().stage, 'held');
  const [phase, ...rest] = w.open();
  assert.equal(rest.length, 0);
  assert.equal(phase.phase, 'held'); assert.equal(phase.cause_code, 'held_stopped'); both({ tech: phase.cause_tech, plain: phase.cause_plain } as Words, 'cause');
  assert.match(phase.cause_plain, /stopped/); assert.match(phase.cause_plain, /until you say so/);
  assert.ok(WAIT_CODES.includes(phase.cause_code));
  assert.equal(one<any>(w.db, "SELECT count(*) AS n FROM questions WHERE task_id='N-1'").n, 0, 'the owner decided, so nobody is asked');
  assert.equal(w.claim(), null, 'a held task is not handed out');
  // The task's story has one line for it, in both wordings.
  const e = all<any>(w.db, "SELECT * FROM events WHERE task_id='N-1'");
  assert.equal(e.length, 1);
  assert.equal(e[0].text_code, 'task_stopped'); assert.equal(e[0].actor_kind, 'owner'); assert.equal(e[0].kind, 'moved');
  both({ tech: e[0].text_tech, plain: e[0].text_plain } as Words, 'event');
  w.everyHeldHasACause();
});

test('stopping a building task ends its leased job and its attempt as stopped, not counted, and the next heartbeat says stop', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE tasks SET attempts_count=1 WHERE id='N-1'").run();
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'build');
  assert.equal(w.task().stage, 'building');
  assert.deepEqual(w.beat([job.id]).commands, [], 'before the stop the machine keeps the job');
  const r = await w.stop();
  assert.equal(r.status, 200);

  assert.equal(one<any>(w.db, 'SELECT state FROM jobs WHERE id=?', job.id).state, 'lost');
  assert.equal(one<any>(w.db, 'SELECT lease_until FROM jobs WHERE id=?', job.id).lease_until, null);
  const a = one<any>(w.db, "SELECT * FROM attempts WHERE task_id='N-1'");
  assert.equal(a.outcome, 'stopped'); assert.equal(a.counted, 0); assert.ok(a.ended_at);
  assert.equal(a.fail_code, 'stopped'); both({ tech: a.fail_tech, plain: a.fail_plain } as Words, 'failure');
  const task = w.task();
  assert.equal(task.stage, 'held'); assert.equal(task.attempts_count, 1, 'a stop does not count against the task');
  assert.equal(w.open().length, 1); assert.equal(w.open()[0].cause_code, 'held_stopped');
  assert.equal(all(w.db, "SELECT 1 FROM jobs WHERE task_id='N-1' AND state IN ('queued','leased')").length, 0);

  const commands = w.beat([job.id]).commands;
  assert.equal(commands.length, 1);
  assert.equal(commands[0].type, 'stop'); assert.equal(commands[0].job_id, job.id);
  w.everyHeldHasACause();

  // A late report for the stopped job changes nothing.
  const snapshot = JSON.stringify([w.task(), all(w.db, 'SELECT * FROM attempts'), all(w.db, 'SELECT * FROM jobs'), all(w.db, 'SELECT * FROM phases'), all(w.db, 'SELECT * FROM events')]);
  const late = w.finish(job, BUILD_OK);
  assert.equal(late.ignored, true);
  assert.equal(JSON.stringify([w.task(), all(w.db, 'SELECT * FROM attempts'), all(w.db, 'SELECT * FROM jobs'), all(w.db, 'SELECT * FROM phases'), all(w.db, 'SELECT * FROM events')]), snapshot);
  assert.equal(w.task().stage, 'held');
});

test('a task in tests whose next job is still queued has that job ended, and nothing runs for it', async (t) => {
  const w = await world(t);
  const build = w.claim()!;
  w.finish(build, BUILD_OK);
  assert.equal(w.task().stage, 'tests');
  assert.equal(one<any>(w.db, "SELECT state FROM jobs WHERE task_id='N-1' AND kind='checks'").state, 'queued');
  assert.equal((await w.stop()).status, 200);
  assert.equal(one<any>(w.db, "SELECT state FROM jobs WHERE task_id='N-1' AND kind='checks'").state, 'lost');
  assert.equal(one<any>(w.db, "SELECT outcome FROM attempts WHERE task_id='N-1'").outcome, 'stopped');
  assert.equal(w.claim(), null, 'the test run is not handed out');
  w.everyHeldHasACause();
});

test('Undo puts a stopped building task back to ready, waiting for its turn, and it can be claimed again', async (t) => {
  const w = await world(t);
  const first = w.claim()!;
  const stopped = await w.stop();
  assert.equal(w.claim(), null);
  const u = await w.call('POST', `/api/undo/${stopped.json.changeId}`);
  assert.equal(u.status, 200);
  assert.equal(w.task().stage, 'ready');
  const [phase, ...rest] = w.open();
  assert.equal(rest.length, 0);
  assert.equal(phase.phase, 'waiting_start'); assert.equal(phase.cause_code, 'waiting_start'); both({ tech: phase.cause_tech, plain: phase.cause_plain } as Words, 'cause');
  const undone = all<any>(w.db, "SELECT * FROM events WHERE task_id='N-1' AND text_code='task_undone'");
  assert.equal(undone.length, 1); both({ tech: undone[0].text_tech, plain: undone[0].text_plain } as Words, 'undo line');
  w.everyHeldHasACause();
  const again = w.claim()!;
  assert.ok(again, 'the task can be claimed again');
  assert.notEqual(again.id, first.id);
  assert.equal(w.task().stage, 'building');
  assert.equal(all(w.db, "SELECT 1 FROM attempts WHERE task_id='N-1'").length, 2);
});

test('Undo of the stop of a ready task keeps it ready and waiting, and the Undo of that Undo holds it again with its cause', async (t) => {
  const w = await world(t);
  const stopped = await w.stop();
  const u = await w.call('POST', `/api/undo/${stopped.json.changeId}`);
  assert.equal(u.status, 200);
  assert.equal(w.task().stage, 'ready'); assert.equal(w.open()[0].cause_code, 'waiting_start');
  const redo = await w.call('POST', `/api/undo/${u.json.changeId}`);
  assert.equal(redo.status, 200);
  assert.equal(w.task().stage, 'held'); assert.equal(w.open().length, 1); assert.equal(w.open()[0].cause_code, 'held_stopped');
  assert.equal(one<any>(w.db, "SELECT count(*) AS n FROM questions WHERE task_id='N-1'").n, 0);
  w.everyHeldHasACause();
});

test('each refusal answers its word code with both wordings, and changes nothing', async (t) => {
  const w = await world(t);
  const checks = JSON.stringify([{ cmd: 'true', expect: 'exit0' }]);
  const addTask = (id: string, stage: string) => w.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES (?,'p1',?,?,?,0,?,0,0)")
    .run(id, Number(id.slice(2)), id, stage, checks);
  for (const [id, stage] of [['N-2', 'merged'], ['N-3', 'dropped'], ['N-4', 'held'], ['N-5', 'triage']]) addTask(id, stage);
  w.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('ph4','N-4','p1','held','held','held','On hold until you answer or decide. Nothing runs on it meanwhile.','template',0)").run();
  const before = JSON.stringify([all(w.db, 'SELECT * FROM tasks'), all(w.db, 'SELECT * FROM events'), all(w.db, 'SELECT * FROM changes')]);
  const expected: [string, string, number][] = [['N-404', 'refusal_task_gone', 404], ['N-2', 'stop_task_ended', 409], ['N-3', 'stop_task_ended', 409], ['N-4', 'stop_task_held', 409], ['N-5', 'stop_task_shaping', 409]];
  const seen = new Set<string>();
  for (const [id, code, status] of expected) {
    const r = await w.stop(id);
    assert.equal(r.status, status, id);
    assert.equal(r.json.code, code, id);
    assert.ok(r.json.tech?.trim(), `${id}: no technical wording`);
    assert.equal(r.json.error, words(code as WordCode).plain, `${id}: the plain wording is the message`);
    seen.add(r.json.code);
  }
  for (const code of STOP_REFUSAL_CODES) { assert.ok(isWordCode(code)); assert.ok(seen.has(code), `${code} was never answered`); }
  assert.equal(JSON.stringify([all(w.db, 'SELECT * FROM tasks'), all(w.db, 'SELECT * FROM events'), all(w.db, 'SELECT * FROM changes')]), before);
  // Stopping twice: the second is refused as already held.
  assert.equal((await w.stop()).status, 200);
  const twice = await w.stop();
  assert.equal(twice.status, 409); assert.equal(twice.json.code, 'stop_task_held');
  w.everyHeldHasACause();
});
