// A paused loop's ideas are still shaped into tasks: only ideas the owner sent or shaped, under the same holds as a
// running loop's and at most ten runs a day, after the running loops, and nothing is built. The answers and Plan say so.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { PAUSED_SHAPINGS_MAX, PAUSED_WINDOW_MS } from '../server/engine/triage.ts';
import { setPhase } from '../server/engine/apply.ts';
import { words } from '../shared/words.ts';
import type { ClaimedJob, FinishRequest, RolePayload } from '../shared/runner-api.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const LATER = 'The task is built once this project\'s loop runs.';
const SAVED = `Saved. The product manager is shaping it. ${LATER}`;
const SHAPING = `The product manager is shaping it. ${LATER}`;
const TOMORROW = 'While the loop is paused, the product manager shapes ideas at most 10 times a day. This one is shaped tomorrow, or when the loop runs.';
const ANSWER = {
  decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/export.test.ts', expect: 'exit0' }], files: ['web/src/export.tsx', 'test/export.test.ts'],
};

/** A finished project whose loop is stopped, on a machine with free slots; its seeded task N-1 is merged. */
async function world(t: TestContext, state: 'stopped' | 'stopping' = 'stopped') {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.exec("UPDATE projects SET setup_state='ready'");
  s.db.prepare('UPDATE loops SET state=?').run(state);
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, body: FinishRequest = { result: { outcome: 'ok', answer: ANSWER } }) => finishWork(ctx, machine, job.id, body);
  /** Sends an idea as the owner does; returns the answer's note and the idea's task. */
  const send = async (project = 'N') => {
    c.tick();
    const r = await s.call('POST', '/api/ideas', { text: 'Export the notes', project });
    assert.equal(r.status, 201);
    const task = one<{ id: string } | undefined>(s.db, 'SELECT id FROM tasks WHERE source_ref=?', r.json.id);
    return { id: r.json.id as string, note: r.json.note as { code: string; tech: string; plain: string }, taskId: task!.id, changeId: r.headers.get('x-change-id')! };
  };
  const line = async (id: string) => (await s.call('GET', '/api/plan')).json.ideas.find((i: any) => i.id === id).status as { tech: string; plain: string };
  const stage = (id: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  const jobs = () => all<{ kind: string; task_id: string | null }>(s.db, 'SELECT kind, task_id FROM jobs ORDER BY created_at, rowid');
  /** Claims and shapes until nothing is handed out; returns how many jobs there were. */
  const shapeAll = () => {
    let n = 0;
    for (let job = claim(); job; job = claim()) { finish(job); c.tick(); n++; assert.ok(n <= 30, 'claims end'); }
    return n;
  };
  return { ...s, c, ctx, machine, claim, finish, send, line, stage, jobs, shapeAll };
}

for (const state of ['stopped', 'stopping'] as const) {
  test(`(1) an idea sent to a ${state} project becomes a ready task with one triage job, and nothing is built`, async (t) => {
    const w = await world(t, state);
    // A ready task and one waiting to be split are left alone too.
    addTask(w.db, 'N-2', 2);
    const idea = await w.send();
    const job = w.claim()!;
    assert.equal(job.payload.kind, 'role');
    assert.equal((job.payload as RolePayload).role_name, 'pm');
    assert.equal(job.payload.task.id, idea.taskId);
    w.finish(job);
    assert.equal(w.stage(idea.taskId), 'ready');
    assert.equal(one<{ state: string }>(w.db, 'SELECT state FROM ideas WHERE id=?', idea.id).state, 'shaped');
    assert.equal(w.claim(), null);
    assert.equal(w.claim(), null);
    assert.deepEqual(w.jobs().map((j) => [j.kind, j.task_id]), [['role', idea.taskId]]);
    assert.equal(one<{ n: number }>(w.db, 'SELECT count(*) AS n FROM attempts').n, 0);
  });
}

test('(1) a bad-feedback idea and one the owner shaped on Plan are served as well', async (t) => {
  const w = await world(t);
  w.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Show the battery',?)").run(T0);
  assert.equal((await w.call('POST', '/api/ideas/i1/shape', {})).status, 200);
  assert.equal((await w.call('POST', '/api/feedback', { verdict: 'bad', about: { kind: 'task', id: 'N-1' }, note: 'Too slow' })).status, 201);
  assert.equal(w.shapeAll(), 2);
});

test('(2) a tester\'s finding and a follow-up in the same project stay in triage', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-2', 2, { stage: 'triage', kind: 'fix', checks: [], files: [] });
  w.db.exec("UPDATE tasks SET source='tester' WHERE id='N-2'");
  addTask(w.db, 'N-3', 3, { stage: 'triage', checks: [], files: [] });
  assert.equal(w.claim(), null);
  const idea = await w.send();
  assert.equal(w.claim()!.payload.task.id, idea.taskId, 'the idea goes past the older tasks');
  assert.equal(w.stage('N-2'), 'triage');
  assert.equal(w.stage('N-3'), 'triage');
});

test('(3) asking many times starts one job', async (t) => {
  const w = await world(t);
  await w.send();
  await w.send();
  assert.ok(w.claim());
  for (let i = 0; i < 5; i++) assert.equal(w.claim(), null);
  assert.equal(w.jobs().length, 1);
});

test('(4) a usage limit holds it until the reset', async (t) => {
  const w = await world(t);
  await w.send();
  const job = w.claim()!;
  const resets_at = w.c.now + 60 * 60_000;
  w.finish(job, { result: { outcome: 'limit', limit: { window: 'five_hour', resets_at, tech: 'five_hour limit' }, detail: 'limit' } });
  assert.equal(w.claim(), null);
  w.c.now = resets_at;
  assert.equal(w.claim()?.payload.kind, 'role');
});

test('(4) the loop\'s pace holds it', async (t) => {
  const w = await world(t);
  w.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','Claude Code',?)").run(T0);
  w.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('pm1','p1','pm','Product manager','v1')").run();
  w.db.exec("UPDATE loops SET goal='steady', week_share=0");
  w.db.prepare(`INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES ('v1','week',40,?,?)`).run(w.c.now + 86_400_000, w.c.now);
  await w.send();
  assert.equal(w.claim(), null);
  w.db.exec('UPDATE loops SET week_share=100; DELETE FROM limit_samples');
  assert.ok(w.claim());
});

test('(4) the machine\'s free slots and the loop\'s engineers hold it', async (t) => {
  const w = await world(t, 'stopping');
  w.db.exec('UPDATE loops SET engineers_max=1');
  addTask(w.db, 'N-2', 2, { stage: 'building' });
  await w.send();
  assert.equal(w.claim(), null, 'the loop\'s one engineer is finishing a task');
  w.db.exec("UPDATE tasks SET stage='merged' WHERE id='N-2'");
  assert.equal(claimWork(w.ctx, w.machine, { free_engineer_slots: 0, free_test_slots: 1 }), null);
  assert.ok(w.claim());
});

for (const [what, sql] of [
  ['a project of the sample data', `INSERT INTO settings (key, value) VALUES ('sample_data', '{"projects":["p1"],"machines":[],"providers":[],"live":""}')`],
  ['a project still being set up', "UPDATE projects SET setup_state='setting_up'"],
  ['a loop that was never started', "UPDATE loops SET state='setting_up'"],
  ['a project with no loop', 'DELETE FROM loops'],
] as const) {
  test(`(5) ${what} gets no job, and is told to wait as before`, async (t) => {
    const w = await world(t);
    w.db.exec(sql);
    const idea = await w.send();
    assert.equal(w.claim(), null);
    assert.equal(w.jobs().length, 0);
    assert.equal(idea.note.code, 'idea_saved_waiting');
    assert.match(idea.note.plain, /^Saved\. The product manager shapes it once this project's loop is running\./);
    assert.match((await w.line(idea.id)).plain, /once this project's loop is running/);
  });
}

test('(6) a running project\'s triage goes first', async (t) => {
  const w = await world(t);
  // The running project comes after the paused one by key, and its task is the newer.
  w.db.prepare("INSERT INTO projects (id, key, name, machine_id, setup_state, created_at) VALUES ('p2','Z','Zeta',?,'ready',?)").run(w.machine, T0);
  w.db.exec("INSERT INTO loops (project_id, state, engineers_max) VALUES ('p2','running',2)");
  const paused = await w.send();
  const running = await w.send('Z');
  const first = w.claim()!;
  assert.equal(first.payload.task.id, running.taskId);
  assert.equal(w.claim(), null, 'the running project still has that task to shape');
  w.finish(first);
  // It is ready now, so the running loop builds it; with nothing left to shape the paused idea has its turn.
  const rest = [w.claim(), w.claim()].map((j) => [j?.payload.kind, j?.payload.task.id]);
  assert.deepEqual(rest, [['role', paused.taskId], ['build', running.taskId]]);
});

test('(7) the answers and Plan say the true words in both wordings', async (t) => {
  const w = await world(t);
  const sent = await w.send();
  assert.equal(sent.note.code, 'idea_saved_paused');
  assert.equal(sent.note.plain, SAVED);
  assert.equal(sent.note.tech, `idea ${sent.id} saved and shaping as ${sent.taskId} (triage): the loop is paused, so nothing is built`);
  w.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Sync',?)").run(T0);
  const shaped = await w.call('POST', '/api/ideas/i1/shape', {});
  assert.equal(shaped.json.note.code, 'idea_shape_paused');
  assert.equal(shaped.json.note.plain, SHAPING);
  assert.match(shaped.json.note.tech, /^idea i1 shaping as N-3 \(triage\): the loop is paused/);
  assert.deepEqual(await w.line('i1'), { tech: shaped.json.note.tech, plain: SHAPING });
  // While the product manager has the job the line stays the same.
  const job = w.claim()!;
  assert.equal((await w.line(sent.id)).plain, SHAPING);
  // A refused answer is a recorded reason, and Plan gives that instead.
  w.finish(job, { result: { outcome: 'ok', answer: { ...ANSWER, checks: [] } } });
  assert.match((await w.line(sent.id)).plain, /It will ask again\.$/);
});

test('(7) a computer that is away is still named, and the task still waits for the loop', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE machines SET state='asleep', last_seen_at=?").run(w.c.now);
  const sent = await w.send();
  assert.equal(sent.note.code, 'idea_saved_away');
  assert.match(sent.note.plain, /^Saved\. The computer "Laptop" has not answered since \d\d:\d\d.*when it is back\. The task is built once this project's loop runs\.$/);
  assert.match(sent.note.tech, /machine asleep since .*; the loop is paused$/);
  assert.equal((await w.line(sent.id)).plain, sent.note.plain.replace('Saved. ', ''));
});

test('(7) shaping that has stopped is not said to go on', async (t) => {
  const w = await world(t);
  const sent = await w.send();
  setPhase(w.db, { id: sent.taskId, project_id: 'p1' }, { phase: 'waiting_start', cause: { code: 'triage_machine_stopped', params: { n: 3 } } }, w.c.now);
  assert.equal((await w.line(sent.id)).plain, words('triage_machine_stopped', { n: 3 }).plain);
});

test('(8) Undo of the idea before it is shaped leaves nothing to run', async (t) => {
  const w = await world(t);
  const sent = await w.send();
  assert.equal((await w.call('POST', `/api/undo/${sent.changeId}`)).status, 200);
  assert.equal(w.claim(), null);
  assert.equal(w.jobs().length, 0);
});

test('(9) the eleventh idea in 24 hours waits with its reason, and is shaped when the day has passed', async (t) => {
  const w = await world(t);
  const first = w.c.now;
  for (let i = 0; i < PAUSED_SHAPINGS_MAX; i++) {
    assert.equal((await w.send()).note.code, 'idea_saved_paused');
    assert.equal(w.shapeAll(), 1);
  }
  const eleventh = await w.send();
  assert.equal(eleventh.note.code, 'idea_saved_tomorrow');
  assert.equal(eleventh.note.plain, `Saved. ${TOMORROW}`);
  assert.equal(eleventh.note.tech, `idea ${eleventh.id} saved and waiting as ${eleventh.taskId} (triage): the loop is paused and the limit of 10 shaping runs in 24 hours is reached`);
  assert.equal(w.claim(), null);
  assert.equal((await w.line(eleventh.id)).plain, TOMORROW);
  w.c.now = first + PAUSED_WINDOW_MS + 60_000;
  assert.equal((await w.line(eleventh.id)).plain, SHAPING);
  assert.equal(w.claim()?.payload.task.id, eleventh.taskId);
});

test('(9) ideas still queued count, so the eleventh of a batch is told at once; "Shape it" says the same', async (t) => {
  const w = await world(t);
  const codes = [];
  for (let i = 0; i <= PAUSED_SHAPINGS_MAX; i++) codes.push((await w.send()).note.code);
  assert.deepEqual(codes, [...Array(PAUSED_SHAPINGS_MAX).fill('idea_saved_paused'), 'idea_saved_tomorrow']);
  w.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Sync',?)").run(T0);
  w.c.tick();
  const shaped = await w.call('POST', '/api/ideas/i1/shape', {});
  assert.equal(shaped.json.note.code, 'idea_shape_tomorrow');
  assert.equal(shaped.json.note.plain, TOMORROW);
  assert.equal(w.shapeAll(), PAUSED_SHAPINGS_MAX);
});

test('(9) the waiting idea is shaped as soon as the loop runs', async (t) => {
  const w = await world(t);
  for (let i = 0; i < PAUSED_SHAPINGS_MAX; i++) { await w.send(); w.shapeAll(); }
  const eleventh = await w.send();
  w.db.exec("UPDATE loops SET state='running'");
  assert.equal(w.claim()?.payload.task.id, eleventh.taskId);
});
