// A project with a Build loop and a maintenance loop (job 'maintain'): who builds what, that no task is taken twice and no
// two tasks on the same files run together, the shared machine slots, stopping one loop, the project's own jobs, an owner's
// bug report while Build is paused, and the part of the usage line that Build keeps free.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { PM_KIND_SCHEMA, PM_SCHEMA } from '../server/engine/roles/pm.ts';
import type { FlowEvent } from '../shared/flow.ts';
import type { ClaimedJob, JobResult, RolePayload } from '../shared/runner-api.ts';
import { WAIT_CODES } from '../shared/words.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const DAY = 24 * 3_600_000;
const FEATURES_WAIT = 'New features wait: the Build loop is paused.';
const KEPT = /^Build waits: the rest is kept for the maintenance loop\./;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const ANSWER = {
  decision: 'now', size: 'S', risk: 'low', priority: 'high', priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/export.test.ts', expect: 'exit0' }], files: ['web/src/export.tsx'], goal: '',
};

type State = 'running' | 'stopped' | 'stopping';

/** Build (the project's own loop, id p1) and a maintenance loop 'm', on one machine; the seeded task is taken away. */
async function world(t: TestContext, o: { build?: State; maintain?: State; slots?: number; engineers?: number } = {}) {
  const c = clock(T0);
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=?, test_slots=5').run(o.slots ?? 10);
  seedProject(s.db, machine, { engineersMax: o.engineers ?? 5 });
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.exec("UPDATE projects SET setup_state='ready'");
  s.db.prepare("UPDATE loops SET state=? WHERE id='p1'").run(o.build ?? 'running');
  s.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state, engineers_max) VALUES ('m','p1','Look after','maintain',1,?,?)")
    .run(o.maintain ?? 'running', o.engineers ?? 5);

  let seq = 0;
  /** A ready task with a file of its own, unless one is named. */
  const task = (kind: string, extra: { files?: string[]; stage?: string; title?: string } = {}) => {
    seq++;
    addTask(s.db, `N-${seq}`, seq, { kind, files: extra.files ?? [`f${seq}.ts`], stage: extra.stage, title: extra.title });
    return `N-${seq}`;
  };
  const claim = (from = machine, free = 1) => claimWork(ctx, from, { free_engineer_slots: free, free_test_slots: 1 });
  /** Claims until nothing is handed out. */
  const drain = () => {
    const jobs: ClaimedJob[] = [];
    for (let job = claim(); job; job = claim()) { jobs.push(job); c.tick(); assert.ok(jobs.length <= 40, 'claims end'); }
    return jobs;
  };
  const built = () => all<{ task_id: string; loop_id: string }>(s.db, 'SELECT task_id, loop_id FROM attempts ORDER BY task_id, n').map((a) => [a.task_id, a.loop_id]);
  const wait = (id: string) => one<{ cause_code: string; cause_tech: string; cause_plain: string } | undefined>(s.db, 'SELECT cause_code, cause_tech, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const loopState = (id: string) => one<{ state: string }>(s.db, 'SELECT state FROM loops WHERE id=?', id).state;
  const set = (id: string, state: State) => s.db.prepare('UPDATE loops SET state=? WHERE id=?').run(state, id);
  const apply = (id: string, event: FlowEvent) => inTransaction(ctx, (ob) => applyEvent(ctx, ob, id, event));
  const finish = (job: ClaimedJob, result: unknown) => finishWork(ctx, machine, job.id, { result: result as JobResult });
  const person = (id: string, loop: string | null, template = 'engineer') =>
    s.db.prepare('INSERT INTO people (id, project_id, template, name, loop_id) VALUES (?,?,?,?,?)').run(id, 'p1', template, `Person ${id}`, loop);
  const card = async (id: string) => ((await s.call('GET', '/api/now?since=0')).json.cards as { id: string; status: { plain: string } }[]).find((x) => x.id === id)!;
  return { ...s, c, ctx, machine, task, claim, drain, built, wait, loopState, set, apply, finish, person, card };
}
type World = Awaited<ReturnType<typeof world>>;
const taskOf = (job: ClaimedJob) => job.payload.task.id;

/** Every wait has a code the product knows and both wordings, and the plain one holds no id. */
function assertWaits(w: World) {
  for (const p of all<{ cause_code: string; cause_tech: string; cause_plain: string }>(w.db, "SELECT * FROM phases WHERE ended_at IS NULL AND phase LIKE 'waiting%'")) {
    assert.ok((WAIT_CODES as readonly string[]).includes(p.cause_code), p.cause_code);
    assert.ok(p.cause_tech && p.cause_plain);
    assert.doesNotMatch(p.cause_plain, /\b[A-Z]{1,3}-\d+\b|undefined|null|NaN/);
  }
}

test('(1) with Build paused a fix is built by the maintenance loop, and a feature waits and says why', async (t) => {
  const w = await world(t, { build: 'stopped' });
  const feature = w.task('feature');
  const fix = w.task('fix');
  assert.deepEqual(w.drain().map(taskOf), [fix]);
  assert.deepEqual(w.built(), [[fix, 'm']]);
  assert.deepEqual([w.wait(feature)!.cause_code, w.wait(feature)!.cause_plain], ['waiting_build_loop', FEATURES_WAIT]);
  assert.ok(w.wait(feature)!.cause_tech);
  assertWaits(w);
  // The screens say the same, and do not give the fix the paused Build loop's reason.
  assert.ok((await w.card(feature)).status.plain.startsWith(FEATURES_WAIT));
  assert.doesNotMatch((await w.card(fix)).status.plain, /Stopped|ready to start/);
  const now = (await w.call('GET', '/api/now?since=0')).json.figures;
  assert.equal(now.engineers, 5, 'the maintenance loop\'s engineers count');
});

test('(1) a ready fix with Build paused is not shown as stopped, and a ready feature says why before any claim', async (t) => {
  const w = await world(t, { build: 'stopped' });
  const feature = w.task('feature');
  const fix = w.task('fix');
  assert.ok((await w.card(feature)).status.plain.startsWith(FEATURES_WAIT));
  assert.doesNotMatch((await w.card(fix)).status.plain, /Stopped|ready to start|ahead/, 'a waiting feature is not ahead of it');
  const asked = (await w.call('GET', '/api/ask?q=waiting&since=0')).json.groups as { text: { plain: string }; tasks: { id: string }[] }[];
  assert.deepEqual(asked.find((g) => g.text.plain === FEATURES_WAIT)!.tasks.map((x) => x.id), [feature]);
});

test('(1) a feature that waited goes on once the Build loop runs again', async (t) => {
  const w = await world(t, { build: 'stopped' });
  const feature = w.task('feature');
  assert.equal(w.claim(), null);
  w.set('p1', 'running');
  assert.equal(taskOf(w.claim()!), feature);
  assert.deepEqual(w.built(), [[feature, 'p1']]);
});

test('(2) with both running, two machines asking many times never start a task twice; each kind goes to its loop', async (t) => {
  const w = await world(t);
  const other = joinMachine(w.db, 'Desktop').machine_id;
  w.db.prepare('UPDATE machines SET engineer_slots=10 WHERE id=?').run(other);
  const kinds = ['feature', 'fix', 'feature', 'docs', 'chore', 'feature', 'test', 'audit'];
  const ids = kinds.map((k) => w.task(k));
  const taken: string[] = [];
  for (let i = 0; i < 30; i++) {
    for (const from of [w.machine, other]) {
      const job = w.claim(from);
      if (job?.payload.kind === 'build') taken.push(taskOf(job));
    }
    w.c.tick();
  }
  assert.deepEqual([...taken].sort(), [...ids].sort(), 'every task once');
  assert.deepEqual(w.built(), ids.map((id, i) => [id, kinds[i] === 'feature' ? 'p1' : 'm']).sort());
});

test('(3) two tasks on the same file never run together, whichever loops they belong to', async (t) => {
  const w = await world(t);
  const feature = w.task('feature', { files: ['same.ts'] });
  const fix = w.task('fix', { files: ['same.ts'] });
  const jobs = w.drain();
  assert.equal(jobs.length, 1);
  const waiting = taskOf(jobs[0]) === feature ? fix : feature;
  assert.equal(w.wait(waiting)!.cause_code, 'waiting_overlap');
});

test('(4) both loops together never pass the machine\'s slots', async (t) => {
  const w = await world(t, { slots: 3, engineers: 3 });
  for (let i = 0; i < 4; i++) { w.task('feature'); w.task('fix'); }
  assert.equal(w.drain().length, 3);
  for (let i = 0; i < 5; i++) assert.equal(w.claim(w.machine, 1), null);
  assert.equal(all(w.db, 'SELECT 1 FROM attempts').length, 3);
  assertWaits(w);
});

test('(4) a review queued for the Build loop uses a slot the maintenance loop cannot take', async (t) => {
  const w = await world(t, { slots: 2, engineers: 2 });
  const reviewing = w.task('feature', { stage: 'review' });
  w.db.prepare("INSERT INTO attempts (id, task_id, n, machine_id, started_at, loop_id) VALUES ('a1',?,1,?,?,'p1')").run(reviewing, w.machine, T0);
  w.task('fix'); const second = w.task('fix');
  assert.equal(w.drain().length, 1);
  assert.deepEqual([w.wait(second)!.cause_code, w.wait(second)!.cause_plain], ['waiting_slot', 'Waiting for a free engineer: all 2 are busy.']);
});

test('(5) stopping the Build loop leaves maintenance working, and it stops once its own tasks end', async (t) => {
  const w = await world(t);
  const feature = w.task('feature');
  const fix = w.task('fix');
  assert.equal(w.drain().length, 2);
  assert.equal((await w.call('POST', '/api/loops/p1/stop')).json.state, 'stopping');
  const later = w.task('fix');
  assert.equal(taskOf(w.claim()!), later);
  w.apply(feature, { type: 'owner_stop' });
  assert.equal(w.loopState('p1'), 'stopped', 'the maintenance loop\'s started tasks do not hold it');
  assert.equal(w.loopState('m'), 'running');
  assert.equal(one<{ stage: string }>(w.db, 'SELECT stage FROM tasks WHERE id=?', fix).stage, 'building');
});

test('(5) a Build loop with no started task of its own stops at once; a stopping maintenance loop waits only for its own', async (t) => {
  const w = await world(t, { build: 'stopped' });
  const fix = w.task('fix');
  w.task('feature');
  assert.equal(w.drain().length, 1);
  w.set('p1', 'running');
  assert.equal(w.drain().length, 1, 'the feature');
  w.set('m', 'stopping');
  const again = w.task('fix');
  assert.equal(taskOf(w.claim()!), again, 'the Build loop takes fixes meanwhile');
  w.apply(fix, { type: 'owner_stop' });
  assert.equal(w.loopState('m'), 'stopped');
  assert.equal(w.loopState('p1'), 'running');

  const idle = await world(t);
  idle.set('p1', 'stopped');
  idle.task('fix');
  assert.equal(idle.drain().length, 1);
  idle.set('p1', 'running');
  assert.equal((await idle.call('POST', '/api/loops/p1/stop')).json.state, 'stopped');
});

test('(6) with the maintenance loop stopped, fixes go to the Build loop again', async (t) => {
  const w = await world(t, { maintain: 'stopped' });
  const fix = w.task('fix');
  assert.equal(taskOf(w.claim()!), fix);
  assert.deepEqual(w.built(), [[fix, 'p1']]);
});

test('(7) the lead, the product manager and the tests of the main line are made once for the project', async (t) => {
  for (const build of ['running', 'stopped'] as const) {
    const w = await world(t, { build });
    w.person('lead', null, 'lead');
    w.db.prepare("UPDATE people SET runs='every_minutes', runs_arg=5 WHERE id='lead'").run();
    w.task('feature', { stage: 'triage' });
    const merged = w.task('fix', { stage: 'merged' });
    w.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(T0 - 1000, 'a'.repeat(40), merged);
    w.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
    for (let i = 0; i < 8; i++) w.claim();
    const count = (where: string) => one<{ n: number }>(w.db, `SELECT count(*) AS n FROM jobs WHERE ${where}`).n;
    assert.equal(count("json_extract(payload,'$.role_name')='lead'"), 1, build);
    assert.equal(count("json_extract(payload,'$.role_name')='pm'"), 1, build);
    assert.equal(count("kind='batch'"), 1, build);
  }
});

test('goals are planned only while the Build loop runs', async (t) => {
  for (const [build, planned] of [['stopped', 0], ['running', 1]] as const) {
    const w = await world(t, { build });
    w.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v','claude-code','Claude',?)").run(T0);
    w.db.prepare(`INSERT INTO people (id, project_id, template, name, may, provider_id, runs)
      VALUES ('pm','p1','product-manager','Product manager','tasks','v','queue_low')`).run();
    w.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'Make export reliable',?)").run(T0);
    w.c.tick(5000);
    for (let i = 0; i < 3; i++) w.claim();
    assert.equal(all(w.db, "SELECT 1 FROM jobs WHERE json_extract(payload,'$.role_name')='goals'").length, planned, build);
  }
});

test('a maintenance loop that goes fast stops at its own finish-by date, and Build works on', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE loops SET goal='fast', finish_by=? WHERE id='m'").run(T0 - 1);
  const fix = w.task('fix');
  assert.equal(taskOf(w.claim()!), fix);
  assert.equal(w.loopState('m'), 'stopped');
  assert.equal(w.loopState('p1'), 'running');
  assert.deepEqual(w.built(), [[fix, 'p1']]);
});

/** Sends an idea as the owner does; returns the product manager's job for it. */
async function idea(w: World) {
  const r = await w.call('POST', '/api/ideas', { text: 'The export button does nothing', project: 'N' });
  assert.equal(r.status, 201);
  const job = w.claim()!;
  assert.equal((job.payload as RolePayload).role_name, 'pm');
  return job;
}
const kindOfTask = (w: World, id: string) => one<{ kind: string }>(w.db, 'SELECT kind FROM tasks WHERE id=?', id).kind;

test('(8) an owner\'s idea that triage calls a fix is built while Build is paused; one it calls a feature waits', async (t) => {
  for (const kind of ['fix', 'feature']) {
    const w = await world(t, { build: 'stopped' });
    const job = await idea(w);
    const payload = job.payload as RolePayload;
    assert.deepEqual(payload.schema, PM_KIND_SCHEMA);
    assert.match(payload.prompt, /Kind is "fix" when something that exists does not work/);
    w.finish(job, { outcome: 'ok', answer: { ...ANSWER, kind } });
    const id = taskOf(job);
    assert.equal(kindOfTask(w, id), kind);
    const next = w.claim();
    if (kind === 'fix') {
      assert.equal(taskOf(next!), id);
      assert.deepEqual(w.built(), [[id, 'm']]);
    } else {
      assert.equal(next, null);
      assert.equal(w.wait(id)!.cause_plain, FEATURES_WAIT);
    }
  }
});

test('(8) without a kind the task stays as it is, and a kind that is neither is refused', async (t) => {
  const w = await world(t, { build: 'stopped' });
  const job = await idea(w);
  w.finish(job, { outcome: 'ok', answer: ANSWER });
  assert.equal(kindOfTask(w, taskOf(job)), 'feature');

  const bad = await world(t, { build: 'stopped' });
  const refused = await idea(bad);
  bad.finish(refused, { outcome: 'ok', answer: { ...ANSWER, kind: 'chore' } });
  assert.equal(one<{ stage: string }>(bad.db, 'SELECT stage FROM tasks WHERE id=?', taskOf(refused)).stage, 'triage');
  assert.equal(bad.wait(taskOf(refused))!.cause_code, 'waiting_triage');
});

test('(8) the kind of what a tester, an auditor or a designer found cannot be changed this way', async (t) => {
  for (const [source, kind] of [['tester', 'fix'], ['auditor', 'audit'], ['designer idea', 'feature']]) {
    const w = await world(t);
    const id = w.task(kind, { stage: 'triage' });
    if (source === 'designer idea') {
      w.db.prepare("INSERT INTO ideas (id, project_id, text, state, task_ids, created_at) VALUES ('i1','p1','A new screen','shaping',?,?)").run(JSON.stringify([id]), T0);
      w.db.prepare("INSERT INTO changes (id, at, actor, via, table_name, row_id) VALUES ('c1',?,'system','engine','found_idea','i1')").run(T0);
      w.db.prepare("UPDATE tasks SET source='idea', source_ref='i1' WHERE id=?").run(id);
    } else w.db.prepare('UPDATE tasks SET source=? WHERE id=?').run(source, id);
    const job = w.claim()!;
    assert.deepEqual((job.payload as RolePayload).schema, PM_SCHEMA, source);
    w.finish(job, { outcome: 'ok', answer: { ...ANSWER, kind: kind === 'feature' ? 'fix' : 'feature' } });
    assert.equal(kindOfTask(w, id), kind, source);
    assert.equal(one<{ n: number }>(w.db, "SELECT count(*) AS n FROM events WHERE task_id=? AND json_extract(data,'$.ignored[0]')='kind'", id).n, 1, source);
  }
});

test('the engineer comes from the people of the loop that takes the task, and a rule naming another loop\'s person is passed over', async (t) => {
  const w = await world(t);
  w.person('builder', null);
  w.person('keeper', 'm');
  w.db.prepare(`INSERT INTO assign_rules (id, project_id, sort, match, person_id, label_tech, label_plain) VALUES ('r1','p1',1,'{}','builder','all to builder','Everything to the builder')`).run();
  const feature = w.task('feature');
  const fix = w.task('fix');
  assert.equal(w.drain().length, 2);
  const who = (id: string) => one<{ person_id: string }>(w.db, 'SELECT person_id FROM attempts WHERE task_id=?', id).person_id;
  assert.equal(who(feature), 'builder');
  assert.equal(who(fix), 'keeper');
});

test('a loop with no people of its own does not borrow another loop\'s', async (t) => {
  const w = await world(t, { build: 'stopped' });
  w.person('builder', null);
  const fix = w.task('fix');
  w.db.prepare("UPDATE tasks SET assignee_person_id='builder' WHERE id=?").run(fix);
  assert.equal(taskOf(w.claim()!), fix);
  assert.equal(one<{ person_id: string | null }>(w.db, 'SELECT person_id FROM attempts WHERE task_id=?', fix).person_id, null);
  assert.equal(one<{ assignee_person_id: string | null }>(w.db, 'SELECT assignee_person_id FROM tasks WHERE id=?', fix).assignee_person_id, null);
});

/** Half the week has passed at T0: a share of 50 may have used 25, and with a reserve of 20 Build may have used 20. */
function usage(w: World, used: number, window = 'week') {
  const half = window === 'week' ? 3.5 * DAY : 2.5 * 3_600_000;
  w.db.prepare("INSERT OR IGNORE INTO providers (id, kind, name, created_at) VALUES ('v','claude-code','Claude',?)").run(T0);
  w.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (\'v\',?,?,?,?)').run(window, used, T0 + half, w.c.now);
  w.db.prepare("UPDATE loops SET reserve_pct=20 WHERE id='m'").run();
}

for (const [goal, window, used] of [['steady', 'week', 22], ['half', 'five_hour', 22]] as const) {
  test(`(9) with a reserve, Build stops at the lowered line while maintenance still starts work (${goal})`, async (t) => {
    const w = await world(t);
    w.db.prepare('UPDATE loops SET goal=?').run(goal);
    usage(w, used, window);
    const feature = w.task('feature');
    const fix = w.task('fix');
    assert.deepEqual(w.drain().map(taskOf), [fix]);
    assert.equal(w.wait(feature)!.cause_code, 'waiting_reserve');
    assert.match(w.wait(feature)!.cause_plain, KEPT);
    assert.ok(w.wait(feature)!.cause_tech);
    assertWaits(w);
    // With the maintenance loop stopped Build has its whole line again.
    w.set('m', 'stopped');
    assert.equal(taskOf(w.claim()!), feature);
  });
}

test('(9) past the whole line the wait is the usual pace wait, and a fast loop has nothing to lower', async (t) => {
  const w = await world(t);
  usage(w, 30);
  const feature = w.task('feature');
  assert.equal(w.claim(), null);
  assert.equal(w.wait(feature)!.cause_code, 'waiting_pace');
  w.db.prepare("UPDATE loops SET goal='fast' WHERE id='p1'").run();
  assert.equal(taskOf(w.claim()!), feature);
});

test('(9) a review follows the line of the loop that built the change', async (t) => {
  const w = await world(t);
  const feature = w.task('feature');
  const fix = w.task('fix');
  for (const job of w.drain()) w.finish(job, BUILD_OK);
  for (let job = w.claim(w.machine, 0); job; job = w.claim(w.machine, 0)) w.finish(job, { outcome: 'passed' });
  usage(w, 22);
  const reviews = w.drain().filter((j) => j.payload.kind === 'review');
  assert.deepEqual(reviews.map(taskOf), [fix]);
  assert.equal(w.wait(feature)!.cause_code, 'waiting_reserve');
});
