// While the main line is red, what a Critical or repair task waits for is still built (server/engine/red-line.ts): held, both
// would stand still for ever. These are the red main line cases of the loop's pick.py (pick-test.py), ported.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const MAIN = 'npm test';

/** A development project on a red main line. Its seeded task N-1 is Medium; `add` gives the next one, N-2 and so on. */
function world(o: { red?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5 });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  if (o.red !== false) s.db.prepare('UPDATE projects SET red_since=? WHERE id=?').run(T0 - 60_000, 'p1');
  let seq = 1;
  const add = (priority: string, more: { kind?: string; stage?: string } = {}) => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { priority, ...more });
    return id;
  };
  const waitsFor = (task: string, dep: string) => s.db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(task, dep);
  const claim = (): ClaimedJob | null => { c.tick(); return claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 }); };
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  const stage = (id: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  const building = () => all<{ id: string }>(s.db, "SELECT id FROM tasks WHERE stage='building' ORDER BY id").map((t) => t.id);
  const waits = (id: string) => all<{ phase: string; cause_code: string | null }>(s.db, 'SELECT phase, cause_code FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const assertWaits = (id: string, code: 'waiting_red' | 'waiting_deps') => {
    assert.equal(stage(id), 'ready');
    assert.deepEqual(waits(id).map((p) => [p.phase, p.cause_code]), [[code, code]]);
  };
  return { s, c, add, waitsFor, claim, finish, stage, building, waits, assertWaits };
}

for (const [name, priority, kind] of [['Critical', 'critical', 'feature'], ['repair', 'medium', 'repair']] as const) {
  test(`what a ${name} task waits for is started, and an unrelated High task keeps its red wait`, (t) => {
    const w = world(); t.after(w.s.close);
    const low = w.add('low');
    const urgent = w.add(priority, { kind });
    const high = w.add('high');
    w.waitsFor(urgent, low);

    assert.equal(w.claim()?.payload.kind, 'build');
    assert.deepEqual(w.building(), [low]);
    w.assertWaits(urgent, 'waiting_deps');
    w.assertWaits(high, 'waiting_red');
    w.assertWaits('N-1', 'waiting_red');
    const cause = one<{ cause_tech: string; cause_plain: string }>(w.s.db, 'SELECT cause_tech, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', high);
    assert.match(cause.cause_plain, /Notch/);
    assert.ok(cause.cause_tech && cause.cause_tech !== cause.cause_plain);
  });
}

test('two levels down: only the lowest starts, and the middle one starts once it is merged', (t) => {
  const w = world(); t.after(w.s.close);
  const low = w.add('low');
  const middle = w.add('medium');
  const critical = w.add('critical');
  w.waitsFor(critical, middle);
  w.waitsFor(middle, low);

  assert.ok(w.claim());
  assert.equal(w.claim(), null);
  assert.deepEqual(w.building(), [low]);
  w.assertWaits(middle, 'waiting_deps');
  w.assertWaits(critical, 'waiting_deps');

  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id=?").run(low);
  assert.ok(w.claim());
  assert.deepEqual(w.building(), [middle]);
});

test('a merged and a dropped urgent task open nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const first = w.add('low');
  const second = w.add('low');
  w.waitsFor(w.add('critical', { stage: 'merged' }), first);
  w.waitsFor(w.add('medium', { kind: 'repair', stage: 'dropped' }), second);

  assert.equal(w.claim(), null);
  w.assertWaits(first, 'waiting_red');
  w.assertWaits(second, 'waiting_red');
});

for (const stage of ['merged', 'dropped']) {
  test(`the chain does not go on through a ${stage} task`, (t) => {
    const w = world(); t.after(w.s.close);
    const below = w.add('low');
    const between = w.add('low', { stage });
    const critical = w.add('critical');
    w.waitsFor(critical, between);
    w.waitsFor(between, below);

    // The Critical task itself has nothing open to wait for, so it is built; what lies below the ended task is not needed.
    assert.ok(w.claim());
    assert.deepEqual(w.building(), [critical]);
    w.assertWaits(below, 'waiting_red');
  });
}

test('a circle of two tasks under a Critical one does not hang the claim', (t) => {
  const w = world(); t.after(w.s.close);
  const a = w.add('low');
  const b = w.add('low');
  const critical = w.add('critical');
  w.waitsFor(critical, a);
  w.waitsFor(a, b);
  w.waitsFor(b, a);

  assert.equal(w.claim(), null);
  w.assertWaits(a, 'waiting_deps');
  w.assertWaits(b, 'waiting_deps');
  w.assertWaits('N-1', 'waiting_red');
});

test('an urgent task of another project opens nothing in this one', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO projects (id, key, name, stage, red_since, created_at) VALUES ('p2','K','Kite','development',?,?)").run(T0, T0);
  w.s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, priority, checks, created_at, updated_at) VALUES ('K-1','p2',1,'Other','ready',?,'critical',?,?,?)").run(T0, '[{"cmd":"true","expect":"exit0"}]', T0, T0);
  w.waitsFor('K-1', 'N-1');

  assert.equal(w.claim(), null);
  w.assertWaits('N-1', 'waiting_red');
});

test('a task already waiting for the main line starts once an urgent task waits for it', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim(), null);
  w.assertWaits('N-1', 'waiting_red');

  w.waitsFor(w.add('critical'), 'N-1');
  assert.ok(w.claim());
  assert.deepEqual(w.building(), ['N-1']);
  assert.deepEqual(w.waits('N-1').map((p) => p.phase), ['building']);
});

for (const needed of [true, false]) {
  test(`a check the main line fails itself ${needed ? 'counts for a task an urgent task waits for' : 'does not count for an ordinary task'}`, (t) => {
    const w = world({ red: false }); t.after(w.s.close);
    const turnRed = () => {
      const id = startBatch(w.s.db, 'p1', 'feed123', w.c.tick())!;
      applyBatchResult(w.s.db, id, { result: 'red', failures: [{ cmd: MAIN, expect: 'exit0', exit: 1 }] }, w.c.tick());
      // The red run also made a repair task. It is set aside, so only N-1 can be built.
      w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE kind='repair'").run();
    };
    // The needed task starts while the main line is red; an ordinary one can only have started before it turned red.
    if (needed) { w.waitsFor(w.add('critical'), 'N-1'); turnRed(); }
    const build = w.claim()!;
    assert.equal(build.payload.kind, 'build');
    if (!needed) turnRed();

    w.finish(build, { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['one'] });
    const checks = w.claim()!;
    assert.equal(checks.payload.kind, 'checks');
    w.finish(checks, { outcome: 'failed', failed: { cmd: MAIN, exit: 1, output_tail: 'not ok' } });

    const attempt = one<{ outcome: string; counted: number }>(w.s.db, "SELECT outcome, counted FROM attempts WHERE task_id='N-1'");
    assert.deepEqual([attempt.outcome, attempt.counted], needed ? ['checks_failed', 1] : ['requeued_red', 0]);
    assert.equal(one<{ attempts_count: number }>(w.s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count, needed ? 1 : 0);
  });
}
