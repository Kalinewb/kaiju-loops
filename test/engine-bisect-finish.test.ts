// What a finished bisect job records: a reverted task goes back to ready with what failed, and every other ending says so in
// words and changes no task. The job is made with createJob and leaseJob, as the hand-out is another task. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJob, leaseJob } from '../server/engine/jobs.ts';
import { HINT_MAX_CHARS } from '../server/engine/bisect-finish.ts';
import { finishWork } from '../server/engine/report.ts';
import { BISECT_CODES, words } from '../shared/words.ts';
import { HttpError } from '../server/http/errors.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const RED_SHA = 'a'.repeat(40);
const REVERT_SHA = 'b'.repeat(40);
const FAILED = { cmd: 'npm test', exit: 1, output_tail: 'not ok 3 - the thing\n  expected 1, got 2' };

/** A Maintained project whose main line is red on RED_SHA, with merged tasks N-2 and N-3 and a repair task nowhere. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  for (const [i, id] of ['N-2', 'N-3'].entries()) {
    addTask(s.db, id, i + 2, { stage: 'merged' });
    s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=?, attempts_count=2, hint='an older hint' WHERE id=?").run(T0 - 1000 * (10 - i), `sha${i}`, id);
  }
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b-old','p1','old','g0',?,?,'red','[]')").run(T0 - 9000, T0 - 8000);
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b-red','p1',?,'g0',?,?,'red',?)")
    .run(RED_SHA, T0 - 500, T0 - 400, JSON.stringify([{ cmd: 'npm test', expect: 'exit0', exit: 1 }]));
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  c.tick(5000);
  const job = (red = RED_SHA) => {
    const id = createJob(s.db, { kind: 'bisect', projectId: 'p1', machineId: m.machine_id, payload: {
      kind: 'bisect', project: { id: 'p1', key: 'N', name: 'Notch', repo_url: null, main_branch: 'main' }, green: 'g0', red,
      merged: [{ task_id: 'N-2', from: 'g0', sha: 'sha0' }, { task_id: 'N-3', from: 'sha0', sha: 'sha1' }], checks: [{ cmd: 'npm test', expect: 'exit0' }], timeout_s: 60,
    } }, c.now);
    leaseJob(s.db, id, c.now, ctx.leaseMs);
    return id;
  };
  const finish = (id: string, req: any) => finishWork(ctx, m.machine_id, id, req);
  const tasks = () => all<any>(s.db, 'SELECT * FROM tasks ORDER BY seq');
  const batch = () => one<any>(s.db, "SELECT * FROM batches WHERE id='b-red'");
  const events = () => all<any>(s.db, "SELECT * FROM events WHERE task_id IS NULL AND kind IN ('red','reverted') ORDER BY rowid");
  return { s, c, ctx, m, job, finish, tasks, batch, events };
}
type World = ReturnType<typeof world>;

const done = (outcomes: { code: string; tech: string }[], o: Record<string, unknown> = {}) =>
  ({ result: { outcome: 'done', culprit: null, revert_sha: null, suspects: [], outcomes, ...o } });
const REVERTED = done([{ code: 'culprit_found', tech: 'N-2 broke it' }, { code: 'reverted', tech: 'reverted N-2 as bbbb' }],
  { culprit: 'N-2', revert_sha: REVERT_SHA, suspects: ['N-2', 'N-3'], failed: FAILED });

const phase = (w: World, id: string) => one<any>(w.s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);

test('a reverted culprit goes back to ready with what failed, and the red run, the events and the phase say so', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.job();
  const before = w.tasks();
  w.ctx.seen.length = 0;
  assert.deepEqual(w.finish(id, REVERTED), { ok: true, ignored: false });

  const n2 = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-2'");
  assert.equal(n2.stage, 'ready'); assert.equal(n2.stage_since, w.c.now);
  assert.equal(n2.merged_at, null); assert.equal(n2.merged_sha, null);
  assert.equal(n2.attempts_count, 2, 'its attempts are kept');
  assert.equal(n2.hint, 'an older hint', "the owner's hint is not touched");
  assert.equal(phase(w, 'N-2').phase, 'waiting_start');
  assert.equal(phase(w, 'N-2').cause_code, 'waiting_start');
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-2' AND ended_at IS NULL").length, 1);

  const taskEvents = all<any>(w.s.db, "SELECT * FROM events WHERE task_id='N-2'");
  assert.equal(taskEvents.length, 1);
  assert.equal(taskEvents[0].kind, 'reverted'); assert.equal(taskEvents[0].actor_kind, 'system');
  assert.equal(taskEvents[0].text_code, 'reverted');
  assert.equal(taskEvents[0].text_plain, words('reverted').plain);
  assert.equal(taskEvents[0].text_tech, words('reverted').tech);
  assert.equal(taskEvents[0].text_plain_by, 'template');

  const b = w.batch();
  assert.equal(b.culprit_task_id, 'N-2'); assert.equal(b.revert_sha, REVERT_SHA);
  assert.equal(one<any>(w.s.db, "SELECT culprit_task_id FROM batches WHERE id='b-old'").culprit_task_id, null, 'only the run that matches the red commit');

  const ev = w.events();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].kind, 'reverted'); assert.equal(ev[0].task_id, null); assert.equal(ev[0].actor_kind, 'system');
  assert.equal(ev[0].text_code, 'reverted'); assert.equal(ev[0].text_plain, words('reverted').plain);
  assert.equal(ev[0].text_tech, 'reverted N-2 as bbbb');
  assert.deepEqual(JSON.parse(ev[0].data), { job_id: id, batch_id: 'b-red', culprit: 'N-2', revert_sha: REVERT_SHA, suspects: ['N-2', 'N-3'] });

  // nothing else changed: N-3 and the project are as they were
  assert.deepEqual(w.tasks().filter((x) => x.id !== 'N-2'), before.filter((x) => x.id !== 'N-2'));
  assert.equal(one<any>(w.s.db, "SELECT red_since FROM projects WHERE id='p1'").red_since, T0 - 400);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', id).state, 'done');
  assert.ok(w.ctx.seen.some((m) => m.topic === 'tasks') && w.ctx.seen.some((m) => m.topic === 'events'));
  // each changed row is in the undo log
  assert.ok(one<any>(w.s.db, "SELECT count(*) AS n FROM changes WHERE table_name='tasks' AND row_id='N-2'").n >= 1);
  assert.equal(one<any>(w.s.db, "SELECT count(*) AS n FROM changes WHERE table_name='batches' AND row_id='b-red'").n, 1);
});

test('the failure on the reverted event is the failing command and the end of its output, cut to 4000 characters in all; the hint stays', (t) => {
  const w = world(); t.after(w.s.close);
  const tail = 'x'.repeat(10000) + 'THE-END';
  w.finish(w.job(), done([{ code: 'reverted', tech: 'ok' }], { culprit: 'N-2', revert_sha: REVERT_SHA, suspects: ['N-2'], failed: { cmd: 'npm test', exit: 1, output_tail: tail } }));
  assert.equal(one<any>(w.s.db, "SELECT hint FROM tasks WHERE id='N-2'").hint, 'an older hint');
  const failure = JSON.parse(one<any>(w.s.db, "SELECT data FROM events WHERE task_id='N-2' AND kind='reverted'").data).failure as string;
  assert.equal(failure.length, HINT_MAX_CHARS);
  assert.ok(failure.endsWith('THE-END'), 'the end of the output is kept');
  assert.ok(failure.includes('npm test'));
});

test('a very long command still gives a failure of at most 4000 characters, and the hint stays', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.job(), done([{ code: 'reverted', tech: 'ok' }], { culprit: 'N-2', revert_sha: REVERT_SHA, suspects: ['N-2'], failed: { cmd: 'c'.repeat(3990), exit: null, output_tail: 'tail' } }));
  assert.equal(one<any>(w.s.db, "SELECT hint FROM tasks WHERE id='N-2'").hint, 'an older hint');
  const failure = JSON.parse(one<any>(w.s.db, "SELECT data FROM events WHERE task_id='N-2' AND kind='reverted'").data).failure as string;
  assert.equal(failure.length, HINT_MAX_CHARS);
});

test('a reverted culprit with no failed command goes back to ready and keeps the hint it had', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.job(), done([{ code: 'reverted', tech: 'ok' }], { culprit: 'N-2', revert_sha: REVERT_SHA, suspects: ['N-2'] }));
  const n2 = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-2'");
  assert.equal(n2.stage, 'ready'); assert.equal(n2.hint, 'an older hint');
});

const ENDINGS: { code: string; culprit?: string; revert?: boolean }[] = [
  { code: 'no_green' }, { code: 'moved_by_hand' }, { code: 'flaky' }, { code: 'could_not_run' }, { code: 'outside_code' },
  { code: 'several_suspects' }, { code: 'not_a_task' }, { code: 'revert_conflict', culprit: 'N-2' }, { code: 'already_gone', culprit: 'N-2' },
  { code: 'main_rewritten', culprit: 'N-2' }, { code: 'push_failed', culprit: 'N-2' }, { code: 'revert_unknown', culprit: 'N-2' }, { code: 'error' }, { code: 'culprit_found', culprit: 'N-2' },
];

test('every other ending changes no task and says so in its own words', (t) => {
  assert.ok(ENDINGS.length >= BISECT_CODES.filter((c) => c !== 'reverted').length - 0);
  for (const e of ENDINGS) {
    const w = world();
    const before = w.tasks();
    const phases = all(w.s.db, 'SELECT * FROM phases');
    const id = w.job();
    w.finish(id, done([{ code: e.code, tech: `detail of ${e.code}` }], { culprit: e.culprit ?? null, suspects: e.culprit ? ['N-2'] : [], failed: FAILED }));
    assert.deepEqual(w.tasks(), before, e.code);
    assert.deepEqual(all(w.s.db, 'SELECT * FROM phases'), phases, e.code);
    assert.equal(all(w.s.db, 'SELECT 1 FROM events WHERE task_id IS NOT NULL').length, 0, e.code);
    const ev = w.events();
    assert.equal(ev.length, 1, e.code);
    assert.equal(ev[0].kind, 'red'); assert.equal(ev[0].task_id, null); assert.equal(ev[0].actor_kind, 'system');
    assert.equal(ev[0].text_code, e.code);
    assert.equal(ev[0].text_plain, words(e.code).plain, e.code);
    assert.equal(ev[0].text_tech, `detail of ${e.code}`);
    assert.equal(ev[0].text_plain_by, 'template');
    assert.equal(JSON.parse(ev[0].data).job_id, id);
    assert.equal(JSON.parse(ev[0].data).batch_id, 'b-red');
    // a named culprit is noted on the red run, with no revert
    assert.equal(w.batch().culprit_task_id, e.culprit ?? null, e.code);
    assert.equal(w.batch().revert_sha, null, e.code);
    assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', id).state, 'done');
    w.s.close();
  }
});

test('the ending is the last step: an earlier "reverted" followed by another step does not revert', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.tasks();
  w.finish(w.job(), done([{ code: 'reverted', tech: 'x' }, { code: 'push_failed', tech: 'y' }], { culprit: 'N-2', revert_sha: REVERT_SHA, suspects: ['N-2'], failed: FAILED }));
  assert.deepEqual(w.tasks(), before);
  assert.equal(w.events()[0].kind, 'red'); assert.equal(w.events()[0].text_code, 'push_failed');
  // the revert it names is noted on the run, which is a fact about what the runner pushed
  assert.equal(w.batch().culprit_task_id, 'N-2'); assert.equal(w.batch().revert_sha, REVERT_SHA);
});

test('a step code that is not a way a bisect ends is refused, and nothing is written', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.tasks();
  const id = w.job();
  assert.throws(() => w.finish(id, done([{ code: 'something_new', tech: 'a newer runner said this' }], { culprit: 'N-2', revert_sha: REVERT_SHA, suspects: ['N-2'] })),
    (e: unknown) => e instanceof HttpError && e.status === 400 && /unknown way of ending/.test(String((e as { extra?: { tech?: string } }).extra?.tech)) && e.message.endsWith('Nothing was changed.'));
  assert.deepEqual(w.tasks(), before);
  assert.equal(w.events().length, 0);
  const state = one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', id).state;
  assert.notEqual(state, 'done'); assert.notEqual(state, 'failed');
});

test('a bisect that was not run says could_not_run, with the runner\'s detail only as the technical text', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.tasks();
  w.finish(w.job(), { result: { outcome: 'not_run', detail: 'no space left on /tmp' } });
  assert.deepEqual(w.tasks(), before);
  const ev = w.events();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].kind, 'red'); assert.equal(ev[0].text_code, 'could_not_run');
  assert.equal(ev[0].text_plain, words('could_not_run').plain);
  assert.equal(ev[0].text_tech, words('could_not_run', { detail: 'no space left on /tmp' }).tech);
  assert.deepEqual(JSON.parse(ev[0].data), { job_id: ev[0] && JSON.parse(ev[0].data).job_id, batch_id: 'b-red', culprit: null, revert_sha: null, suspects: [] });
  assert.equal(w.batch().culprit_task_id, null);
});

test('an error finish says error, and the job is failed', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.tasks();
  const id = w.job();
  assert.deepEqual(w.finish(id, { error: 'the machine fell over: secret-looking text' }), { ok: true, ignored: false });
  assert.deepEqual(w.tasks(), before);
  const ev = w.events();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].kind, 'red'); assert.equal(ev[0].text_code, 'error');
  assert.equal(ev[0].text_plain, words('error').plain); assert.equal(ev[0].text_tech, words('error').tech);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', id).state, 'failed');
});

test('a culprit that is no longer merged changes no task, even when the ending is reverted', (t) => {
  for (const stage of ['ready', 'dropped', 'building']) {
    const w = world();
    w.s.db.prepare("UPDATE tasks SET stage=? WHERE id='N-2'").run(stage);
    const before = w.tasks();
    w.finish(w.job(), REVERTED);
    assert.deepEqual(w.tasks(), before, stage);
    assert.equal(all(w.s.db, "SELECT 1 FROM events WHERE task_id IS NOT NULL").length, 0, stage);
    const ev = w.events();
    assert.equal(ev.length, 1, stage);
    assert.equal(ev[0].kind, 'reverted'); assert.equal(ev[0].text_code, 'reverted');
    assert.equal(w.batch().culprit_task_id, 'N-2', stage);
    w.s.close();
  }
});

test('a culprit that is not a task of this project changes no task and breaks nothing', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES ('p2','O','Other',NULL,?,'maintained',?)").run(w.m.machine_id, T0);
  w.s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES ('O-1','p2',1,'Other task','merged',?,?,?,?)").run(T0, JSON.stringify([{ cmd: 'x', expect: 'exit0' }]), T0, T0);
  for (const culprit of ['O-1', 'ghost']) {
    const before = w.tasks();
    const other = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='O-1'");
    w.finish(w.job(), done([{ code: 'reverted', tech: 'x' }], { culprit, revert_sha: REVERT_SHA, suspects: [culprit], failed: FAILED }));
    assert.deepEqual(w.tasks(), before, culprit);
    assert.deepEqual(one(w.s.db, "SELECT * FROM tasks WHERE id='O-1'"), other, culprit);
    assert.equal(w.batch().culprit_task_id, null, culprit);
    assert.equal(w.batch().revert_sha, null, culprit);
  }
  const ev = w.events();
  assert.equal(ev.length, 2);
  assert.equal(JSON.parse(ev[1].data).culprit, 'ghost');
});

test('a reverted ending with no revert commit changes no task', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.tasks();
  w.finish(w.job(), done([{ code: 'reverted', tech: 'x' }], { culprit: 'N-2', revert_sha: null, suspects: ['N-2'], failed: FAILED }));
  assert.deepEqual(w.tasks(), before);
  assert.equal(w.batch().culprit_task_id, 'N-2'); assert.equal(w.batch().revert_sha, null);
});

test('a job for a commit with no red run on record still gets its event, with no batch', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.job('c'.repeat(40)), done([{ code: 'flaky', tech: 'x' }]));
  const ev = w.events();
  assert.equal(ev.length, 1);
  assert.equal(JSON.parse(ev[0].data).batch_id, null);
  assert.equal(w.batch().culprit_task_id, null);
});

test('the red run is the project\'s latest ended red run with the payload\'s commit', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b-green','p1',?,'g0',?,?,'green','[]')").run(RED_SHA, T0 + 10, T0 + 20);
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b-open','p1',?,'g0',?,NULL,NULL,'[]')").run(RED_SHA, T0 + 30);
  w.finish(w.job(), REVERTED);
  assert.equal(one<any>(w.s.db, "SELECT culprit_task_id FROM batches WHERE id='b-red'").culprit_task_id, 'N-2');
  assert.equal(one<any>(w.s.db, "SELECT culprit_task_id FROM batches WHERE id='b-green'").culprit_task_id, null);
  assert.equal(one<any>(w.s.db, "SELECT culprit_task_id FROM batches WHERE id='b-open'").culprit_task_id, null);
});

test('finishing the same job twice writes nothing the second time', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.job();
  w.finish(id, REVERTED);
  const snap = () => [w.tasks(), w.batch(), all(w.s.db, 'SELECT id FROM events'), all(w.s.db, 'SELECT id FROM phases'), all(w.s.db, 'SELECT id FROM changes')];
  const before = snap();
  w.c.tick(9000);
  assert.deepEqual(w.finish(id, REVERTED), { ok: true, ignored: true });
  assert.deepEqual(w.finish(id, { error: 'late' }), { ok: true, ignored: true });
  assert.deepEqual(snap(), before);
});
