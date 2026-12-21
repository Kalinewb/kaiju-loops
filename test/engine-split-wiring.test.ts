// The split step (docs/ARCHITECTURE.md "Retries and escalation"): a task that used up its tries is split by the product manager,
// or goes to the owner as a question. Driven directly with a fixed clock, as the triage tests are: the loop, the builds that
// fail, the split job a runner would take, and its answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { next } from '../shared/flow.ts';
import type { FlowPolicy } from '../shared/flow.ts';
import { SPLIT_CODES, WAIT_CODES, isWordCode, words } from '../shared/words.ts';
import type { BuildPayload, ClaimedJob, FinishRequest, JobResult, RolePayload } from '../shared/runner-api.ts';
import { inTransaction } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { SPLIT_SCHEMA, buildSplitPrompt } from '../server/engine/roles/split.ts';
import { finishSplit } from '../server/engine/split.ts';
import type { JobRow } from '../server/engine/jobs.ts';
import { PM_SCHEMA } from '../server/engine/roles/pm.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };

const child = (over: Record<string, unknown> = {}) => ({
  title: 'Add the battery reading', body: 'Read the level.', checks: [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], files: ['server/a/*'], ...over,
});
const two = () => [child(), child({ title: 'Show it in the bar', body: 'Draw it.', files: ['web/*'] })];
const answer = (children: unknown, over: Record<string, unknown> = {}) => ({ can_split: true, reason: 'Two areas.', children, ...over });
const ok = (a: unknown): FinishRequest => ({ result: { outcome: 'ok', answer: a } });

/** A running loop with a product manager person (unless `pm` is false) and one ready task, N-1, with three tries. */
function world(o: { pm?: boolean | 'resting'; maxAttempts?: number; engineersMax?: number } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { maxAttempts: o.maxAttempts ?? 3, engineersMax: o.engineersMax ?? 3, files: ['server/*', 'web/*'] });
  s.db.prepare("UPDATE tasks SET priority='high', title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  if (o.pm !== false) {
    s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
      .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
    s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',?)").run(o.pm === 'resting' ? 0 : 1);
  }
  c.tick(5000);
  const claim = (slots = SLOTS) => claimWork(ctx, m.machine_id, slots);
  const finish = (job: { id: string }, body: FinishRequest | JobResult) => finishWork(ctx, m.machine_id, job.id, ('result' in body || 'error' in body ? body : { result: body }) as FinishRequest);
  const task = (id = 'N-1') => one<any>(s.db, 'SELECT * FROM tasks WHERE id=?', id);
  const questions = () => all<any>(s.db, 'SELECT * FROM questions ORDER BY created_at, rowid');
  const openPhase = (id = 'N-1') => all<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const roleJobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='role' ORDER BY created_at, rowid");
  const events = (kind: string) => all<any>(s.db, 'SELECT * FROM events WHERE kind=? ORDER BY at, rowid', kind);
  return { s, c, ctx, m, claim, finish, task, questions, openPhase, roleJobs, events };
}
type W = ReturnType<typeof world>;
const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };

/** Three counted failures in a row: a build that makes a change, and checks that fail. */
function useUpTheTries(w: W, id = 'N-1') {
  for (let i = 0; i < 3; i++) {
    const build = must(w.claim());
    assert.equal((build.payload as BuildPayload).task.id, id);
    w.finish(build, BUILD_OK);
    w.finish(must(w.claim()), CHECKS_FAILED);
  }
}
/** The task has used its tries and the split job is out: returns it. */
function takeSplitJob(w: W) { useUpTheTries(w); return must(w.claim()); }

/** Every row a split may write. */
const snapshot = (w: W) => JSON.stringify(['tasks', 'task_deps', 'phases', 'questions', 'events', 'changes', 'jobs'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY 1, 2`)));
/** Finishes a split job once more, past the check in finishWork that ignores a second report: finishSplit itself must do nothing. */
function finishAgain(w: W, jobId: string, req: FinishRequest) {
  const row = one<JobRow>(w.s.db, 'SELECT * FROM jobs WHERE id=?', jobId);
  inTransaction(w.ctx, (ob) => finishSplit(w.ctx, ob, row, req as Parameters<typeof finishSplit>[3]));
}

test('a third counted failure with a product manager holds the task with split_waiting and writes no question', (t) => {
  const w = world(); t.after(w.s.close);
  useUpTheTries(w);
  const task = w.task();
  assert.equal(task.stage, 'held'); assert.equal(task.attempts_count, 3);
  assert.equal(w.questions().length, 0, 'the owner is not asked yet');
  assert.equal(all(w.s.db, "SELECT 1 FROM events WHERE kind='question'").length, 0);
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 3, 'no fourth attempt');
  const phase = w.openPhase();
  assert.equal(phase.length, 1);
  assert.equal(phase[0].phase, 'held'); assert.equal(phase[0].cause_code, 'split_waiting');
  assert.ok(phase[0].cause_tech && phase[0].cause_plain); assert.notEqual(phase[0].cause_tech, phase[0].cause_plain);
  assert.match(phase[0].cause_plain, /product manager/);
  assert.ok((WAIT_CODES as readonly string[]).includes('split_waiting'));
  // The very next claim hands the task to the product manager, not to an engineer.
  const job = must(w.claim());
  assert.equal(job.payload.kind, 'role'); assert.equal((job.payload as RolePayload).role_name, 'split');
});

test('the same failure with no product manager asks the question as before', (t) => {
  for (const pm of [false, 'resting'] as const) {
    const w = world({ pm }); t.after(w.s.close);
    useUpTheTries(w);
    assert.equal(w.task().stage, 'held');
    const q = w.questions();
    assert.equal(q.length, 1); assert.equal(q[0].body_code, 'question_attempts_cap'); assert.equal(q[0].state, 'open');
    assert.equal(w.openPhase()[0].cause_code, 'held');
    assert.equal(w.claim(), null, 'nothing is claimed: the task waits for the owner');
    assert.equal(w.roleJobs().length, 0, `no split job (${pm})`);
  }
});

test('the split job holds the task, its checks, its files and the failure texts of the counted attempts, and no more', (t) => {
  const w = world(); t.after(w.s.close);
  // One try that did not count: its words must not reach the prompt.
  w.finish(must(w.claim()), { outcome: 'env_failed', detail: 'a detail that is not a failure of the task', files_changed: [] });
  w.c.tick(6 * MINUTE);
  const job = takeSplitJob(w);
  const p = job.payload as RolePayload;
  assert.equal(p.kind, 'role'); assert.equal(p.role_name, 'split');
  assert.equal(p.task.id, 'N-1'); assert.equal(p.project.key, 'N'); assert.equal(p.person_id, 'pm1');
  assert.deepEqual(p.schema, SPLIT_SCHEMA); assert.notDeepEqual(p.schema, PM_SCHEMA);
  assert.deepEqual(p.role, { provider_kind: 'claude-code', model: 'model-strong', tier: 'strong', effort: 'high' });
  assert.ok(p.max_seconds > 0 && p.max_usd !== null && p.max_usd > 0);
  assert.equal(p.prompt, buildSplitPrompt(w.s.db, 'N-1'));
  assert.match(p.prompt, /Show the battery/); assert.match(p.prompt, /The bar should show the battery\./);
  assert.match(p.prompt, /test -f built\.txt/); assert.match(p.prompt, /server\/\*/);
  const failures = all<any>(w.s.db, 'SELECT fail_tech FROM attempts WHERE counted=1 ORDER BY n');
  assert.equal(failures.length, 3);
  for (const f of failures) assert.ok(p.prompt.includes(JSON.stringify(f.fail_tech).slice(1, -1)), 'the stored failure words are in the prompt');
  assert.doesNotMatch(p.prompt, /not a failure of the task/, 'an attempt that did not count adds nothing');
  const row = w.roleJobs()[0];
  assert.equal(row.state, 'leased'); assert.equal(row.task_id, 'N-1'); assert.equal(row.attempt_id, null);
  assert.equal(w.task().stage, 'held', 'nothing is decided until the answer comes');
});

test('at most one split job is open for a project; the loop must run, and the slots must be free', (t) => {
  const w = world(); t.after(w.s.close);
  const job = takeSplitJob(w);
  // A second task that also waits for its split.
  addTask(w.s.db, 'N-2', 2, { title: 'Another', stage: 'held' });
  w.s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('ph2','N-2','p1','held','split_waiting','t','The product manager is splitting it.','template',?)").run(w.c.now);
  assert.equal(w.claim(), null, 'the first split job is still open');
  assert.equal(w.roleJobs().length, 1);
  w.finish(job, ok(answer([child()])));       // refused: one part
  const second = must(w.claim());
  assert.equal((second.payload as RolePayload).task.id, 'N-2', 'the next task waiting for a split goes next');

  const w2 = world({ engineersMax: 1 }); t.after(w2.s.close);
  useUpTheTries(w2);
  w2.s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  assert.equal(w2.claim(), null, 'a loop that is not running starts nothing');
  w2.s.db.prepare("UPDATE loops SET state='running' WHERE project_id='p1'").run();
  assert.equal(w2.claim({ free_engineer_slots: 0, free_test_slots: 1 }), null, 'no free engineer slot on the machine');
  addTask(w2.s.db, 'N-2', 2, { title: 'Busy', stage: 'building' });
  assert.equal(w2.claim(), null, 'the loop\'s one engineer is busy with a build');
  w2.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-2'").run();
  assert.equal((must(w2.claim()).payload as RolePayload).role_name, 'split', 'with a free slot it goes');
  // The split takes the engineer: no build starts beside it.
  addTask(w2.s.db, 'N-3', 3, { title: 'Ready', stage: 'ready' });
  assert.equal(w2.claim(), null);
});

test('a valid two-child answer drops the parent and makes two ready children, all or nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const parentBefore = w.task();
  const job = takeSplitJob(w);
  w.finish(job, ok(answer(two())));

  const parent = w.task();
  assert.equal(parent.stage, 'dropped');
  assert.equal(w.openPhase().length, 0, 'a dropped task waits for nothing');
  assert.equal(w.questions().length, 0);
  const kids = all<any>(w.s.db, "SELECT * FROM tasks WHERE parent_id='N-1' ORDER BY seq");
  assert.deepEqual(kids.map((k) => k.id), ['N-2', 'N-3'], 'the next keys of the project, in order');
  assert.deepEqual(kids.map((k) => k.seq), [2, 3]);
  for (const k of kids) {
    assert.equal(k.project_id, 'p1'); assert.equal(k.stage, 'ready'); assert.equal(k.parent_id, 'N-1');
    assert.equal(k.priority, 'high', 'the parent\'s priority'); assert.equal(k.attempts_count, 0);
    assert.equal(k.source, 'pm'); assert.equal(k.source_ref, 'N-1'); assert.equal(k.kind, parentBefore.kind);
    const phase = w.openPhase(k.id);
    assert.equal(phase.length, 1); assert.equal(phase[0].phase, 'waiting_start'); assert.ok(phase[0].cause_code && phase[0].cause_plain);
  }
  assert.deepEqual(kids.map((k) => k.title), ['Add the battery reading', 'Show it in the bar']);
  assert.deepEqual(kids.map((k) => JSON.parse(k.files)), [['server/a/*'], ['web/*']]);
  assert.deepEqual(kids.map((k) => JSON.parse(k.checks)), [[{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }]]);
  // Files that do not overlap: the two can be built at once.
  const [a, b] = kids.map((k) => JSON.parse(k.files) as string[]);
  assert.ok(a.every((x) => !b.includes(x)));

  const events = w.events('split');
  assert.equal(events.length, 1, 'one line of history');
  assert.equal(events[0].task_id, 'N-1'); assert.equal(events[0].text_code, 'split_done'); assert.equal(events[0].text_plain_by, 'template');
  assert.ok(events[0].text_tech.includes('N-2') && events[0].text_tech.includes('N-3'));
  assert.match(events[0].text_plain, /2 smaller tasks/); assert.match(events[0].text_plain, /Add the battery reading/); assert.match(events[0].text_plain, /Show it in the bar/);
  assert.doesNotMatch(events[0].text_plain, /N-\d/);
  assert.deepEqual(JSON.parse(events[0].data).children, ['N-2', 'N-3']);

  // One line of the undo log for each new task, made from nothing; and one for the parent's drop.
  for (const id of ['N-2', 'N-3']) {
    const lines = all<any>(w.s.db, "SELECT * FROM changes WHERE table_name='tasks' AND row_id=?", id);
    assert.equal(lines.length, 1); assert.equal(lines[0].before, null); assert.equal(JSON.parse(lines[0].after).parent_id, 'N-1');
  }
  const drop = all<any>(w.s.db, "SELECT * FROM changes WHERE table_name='tasks' AND row_id='N-1' ORDER BY at DESC, rowid DESC").find((l) => JSON.parse(l.after).stage === 'dropped');
  assert.ok(drop); assert.equal(JSON.parse(drop.before).stage, 'held');
  assert.ok(w.ctx.seen.some((m) => m.topic === 'tasks')); assert.ok(w.ctx.seen.some((m) => m.topic === 'events'));

  // The job is read once: finishing it again, later, with the same answer changes nothing.
  const after = snapshot(w);
  w.c.tick(MINUTE);
  finishAgain(w, job.id, ok(answer(two())));
  assert.equal(snapshot(w), after);
  // And the children really are built, at the same time.
  const first = must(w.claim()); const second = must(w.claim());
  assert.deepEqual([first, second].map((j) => (j.payload as BuildPayload).task.id).sort(), ['N-2', 'N-3']);
  assert.equal(w.task('N-1').attempts_count, parent.attempts_count);
});

test('the parts take the parent\'s dependencies, and tasks that waited for the parent wait for its parts', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { title: 'Comes first', stage: 'merged' });
  addTask(w.s.db, 'N-3', 3, { title: 'Comes after', stage: 'ready' });
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-1','N-2'), ('N-3','N-1')").run();
  w.finish(takeSplitJob(w), ok(answer(two())));
  const deps = all<any>(w.s.db, 'SELECT task_id, dep_id FROM task_deps ORDER BY task_id, dep_id').map((d) => `${d.task_id}>${d.dep_id}`);
  assert.deepEqual(deps, ['N-1>N-2', 'N-3>N-4', 'N-3>N-5', 'N-4>N-2', 'N-5>N-2'], 'the dropped parent keeps its own, the parts and the dependent link to the parts');
});

test('a split that cannot be written changes nothing at all, and asks the owner that a split could not be written', (t) => {
  const w = world(); t.after(w.s.close);
  takeSplitJob(w);
  const row = { ...all<JobRow>(w.s.db, "SELECT * FROM jobs WHERE kind='role'")[0] };
  const tasksBefore = JSON.stringify(all(w.s.db, 'SELECT * FROM tasks ORDER BY id'));
  const changes = all(w.s.db, 'SELECT 1 FROM changes').length;
  // The second part's insert fails, after the first part was written.
  inTransaction(w.ctx, (ob) => finishSplit({ ...w.ctx, db: failOnSecond(w.s.db, /^INSERT INTO tasks/) }, ob, row, { result: { outcome: 'ok', answer: answer(two()) } }));
  assert.equal(JSON.stringify(all(w.s.db, 'SELECT * FROM tasks ORDER BY id')), tasksBefore, 'no part, no drop');
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks WHERE parent_id IS NOT NULL').length, 0);
  assert.equal(all(w.s.db, 'SELECT 1 FROM changes').length, changes, 'no undo line for a part that was not kept');
  assert.equal(w.events('split').length, 0);
  assert.equal(w.task().stage, 'held');
  const q = w.questions();
  assert.equal(q.length, 1); assert.equal(q[0].body_code, 'question_cannot_split', 'the question says a split was tried');
  assert.ok(q[0].body_plain.includes(words('split_failed').plain), q[0].body_plain);
  const stored = JSON.parse(w.roleJobs()[0].result).refused;
  assert.equal(stored.code, 'split_failed'); assert.equal(stored.plain, words('split_failed').plain);
  assert.ok(stored.tech.includes('disk is full'), 'the cut error text stays as technical detail');
  assert.equal(w.openPhase()[0].cause_code, 'held');
});

/** The same database, but the second run of a statement that starts with `sql` fails. */
function failOnSecond(db: DatabaseSync, sql: RegExp): DatabaseSync {
  let runs = 0;
  return new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (prop !== 'prepare') return typeof v === 'function' ? v.bind(target) : v;
      return (text: string) => {
        const stmt = target.prepare(text);
        if (!sql.test(text)) return stmt;
        return { run: (...a: never[]) => { if (++runs >= 2) throw new Error('disk is full'); return stmt.run(...a); }, get: stmt.get.bind(stmt), all: stmt.all.bind(stmt) };
      };
    },
  });
}

test('an overlapping answer makes no child and asks the question with the refusal\'s plain words', (t) => {
  const w = world(); t.after(w.s.close);
  const bad = answer([child({ files: ['server/*'] }), child({ title: 'Other', files: ['server/db.ts'] })]);
  w.finish(takeSplitJob(w), ok(bad));
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks WHERE parent_id IS NOT NULL').length, 0);
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 1);
  assert.equal(w.task().stage, 'held');
  const q = w.questions();
  assert.equal(q.length, 1); assert.equal(q[0].state, 'open'); assert.equal(q[0].task_id, 'N-1'); assert.equal(q[0].kind, 'question');
  assert.equal(q[0].body_code, 'question_cannot_split');
  assert.ok(q[0].body_plain.includes(words('split_overlap', { a: 1, b: 2 }).plain), q[0].body_plain);
  assert.match(q[0].body_plain, /part 1 and part 2/);
  assert.ok(q[0].body_tech.includes('overlap'));
  assert.deepEqual(JSON.parse(q[0].choices).map((c: any) => c.action), ['retry', 'drop'], 'the same choices as the cap asks');
  assert.equal(w.openPhase()[0].phase, 'held'); assert.equal(w.openPhase()[0].cause_code, 'held');
  assert.equal(w.events('split').length, 0);
  assert.equal(w.events('question').length, 1);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'questions'));
  const result = JSON.parse(w.roleJobs()[0].result);
  assert.equal(result.refused.code, 'split_overlap');
});

test('can_split false, an answer that cannot be read, and a run that gave no data all ask the question', (t) => {
  const cases: [string, FinishRequest, string][] = [
    ['can_split false', ok({ can_split: false, reason: 'One file.', children: [] }), 'split_declined'],
    ['not an answer', ok('I could not decide.'), 'split_unreadable'],
    ['one part', ok(answer([child()])), 'split_count'],
    ['no data', { result: { outcome: 'error', detail: 'no structured answer' } }, 'split_unreadable'],
  ];
  for (const [label, req, code] of cases) {
    const w = world(); t.after(w.s.close);
    w.finish(takeSplitJob(w), req);
    assert.equal(w.task().stage, 'held', label);
    assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 1, `${label}: no child`);
    const q = w.questions();
    assert.equal(q.length, 1, label); assert.equal(q[0].body_code, 'question_cannot_split', label);
    assert.equal(JSON.parse(w.roleJobs()[0].result).refused.code, code, label);
    assert.match(q[0].body_plain, /Tell them what to try next, or drop the task\.$/);
    assert.ok(q[0].body_plain.includes('The engineers tried 3 times'), label);
    assert.doesNotMatch(q[0].body_plain, /I could not decide|One file/, `${label}: the model's own words are not repeated`);
  }
  const w = world(); t.after(w.s.close);
  w.finish(takeSplitJob(w), ok({ can_split: false, reason: 'One file.', children: [] }));
  assert.match(w.questions()[0].body_plain, /cannot be split/);
});

test('a limit result changes no task and no question, and the split is asked for again when the limit lifts', (t) => {
  const w = world(); t.after(w.s.close);
  const job = takeSplitJob(w);
  const before = w.task();
  const resets = w.c.now + HOUR;
  w.c.tick(MINUTE);
  w.finish(job, { result: { outcome: 'limit', limit: { window: 'five_hour', resets_at: resets, tech: 'five_hour limit' }, detail: 'limit' } });
  assert.deepEqual(w.task(), before, 'the task row is as it was');
  assert.equal(w.questions().length, 0);
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 1);
  assert.equal(w.events('split').length, 0);
  const wait = w.openPhase();
  assert.equal(wait.length, 1); assert.equal(wait[0].phase, 'waiting_limit'); assert.equal(wait[0].cause_code, 'waiting_limit');
  assert.ok(wait[0].cause_tech && wait[0].cause_plain);
  assert.equal(w.claim(), null, 'nothing starts while the limit lasts');
  assert.equal(w.roleJobs().length, 1);

  w.c.now = resets + MINUTE;
  const again = must(w.claim());
  assert.equal((again.payload as RolePayload).role_name, 'split');
  assert.equal(w.openPhase()[0].cause_code, 'split_waiting', 'the split is under way again');
  assert.equal(w.task().attempts_count, 3, 'a limit is not a try');
  w.finish(again, ok(answer(two())));
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks WHERE parent_id=\'N-1\'').length, 2);
});

test('a split job that is finished again changes nothing, also while a newer split of the same task is open', (t) => {
  // A limit, then a new split job: the task waits for its split again, so only the mark on the first job keeps it from being read twice.
  const w = world(); t.after(w.s.close);
  const first = takeSplitJob(w);
  const resets = w.c.now + HOUR;
  const limit: FinishRequest = { result: { outcome: 'limit', limit: { window: 'five_hour', resets_at: resets, tech: 'five_hour limit' }, detail: 'limit' } };
  w.finish(first, limit);
  w.c.now = resets + MINUTE;
  const second = must(w.claim());
  assert.notEqual(second.id, first.id);
  assert.equal(w.openPhase()[0].cause_code, 'split_waiting');
  const under = snapshot(w);
  w.c.tick(MINUTE);
  finishAgain(w, first.id, limit);
  assert.equal(w.openPhase()[0].cause_code, 'split_waiting', 'the old limit is not written over the split that is under way');
  assert.equal(snapshot(w), under);
  finishAgain(w, first.id, ok(answer(two())));
  assert.equal(snapshot(w), under, 'nor is an answer taken from a job that has ended');

  // The newer job still counts, once: a refusal asks one question, however often it is finished.
  const no = ok({ can_split: false, reason: 'No.', children: [] });
  w.finish(second, no);
  assert.equal(w.questions().length, 1);
  const asked = snapshot(w);
  w.c.tick(MINUTE);
  finishAgain(w, second.id, no);
  assert.equal(snapshot(w), asked);
});

test('a failure of the machine writes a wait of five minutes, asks nothing and counts for nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const job = takeSplitJob(w);
  const before = w.task();
  w.finish(job, { error: 'the machine ran out of disk' });
  assert.deepEqual(w.task(), before);
  assert.equal(w.questions().length, 0);
  assert.equal(w.openPhase()[0].cause_code, 'waiting_retry');
  assert.equal(w.claim(), null);
  w.c.tick(4 * MINUTE); assert.equal(w.claim(), null, 'not yet');
  w.c.tick(2 * MINUTE);
  assert.equal((must(w.claim()).payload as RolePayload).role_name, 'split');

  // A lost lease writes nothing and the next claim simply asks again.
  const lost = world(); t.after(lost.s.close);
  takeSplitJob(lost);
  lost.s.db.prepare("UPDATE jobs SET state='lost', ended_at=?, lease_until=NULL WHERE kind='role'").run(lost.c.now);
  assert.equal(lost.openPhase()[0].cause_code, 'split_waiting');
  assert.equal((must(lost.claim()).payload as RolePayload).role_name, 'split');
});

test('a child that fails three times asks the question and starts no split job', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(takeSplitJob(w), ok(answer(two())));
  w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-3'").run(); // so the same child is built each time
  const jobs = w.roleJobs().length;
  useUpTheTries(w, 'N-2');
  const kid = w.task('N-2');
  assert.equal(kid.parent_id, 'N-1'); assert.equal(kid.stage, 'held'); assert.equal(kid.attempts_count, 3);
  const q = w.questions().filter((x) => x.task_id === 'N-2');
  assert.equal(q.length, 1, 'it asks the owner at once'); assert.equal(q[0].body_code, 'question_attempts_cap');
  assert.equal(w.openPhase('N-2')[0].cause_code, 'held');
  assert.equal(w.claim(), null);
  assert.equal(w.roleJobs().length, jobs, 'children never split again');
});

test('a task is never split twice', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(takeSplitJob(w), ok({ can_split: false, reason: 'No.', children: [] }));
  assert.equal(w.questions().length, 1);
  // The owner says "Try again": the task goes back to ready (as routes/questions.ts moves it), and fails once more.
  w.s.db.prepare("UPDATE questions SET state='answered', answer='Try again', answered_at=?").run(w.c.now);
  w.s.db.prepare("UPDATE tasks SET stage='ready', stage_since=?, updated_at=? WHERE id='N-1'").run(w.c.now, w.c.now);
  w.s.db.prepare('UPDATE phases SET ended_at=? WHERE task_id=\'N-1\' AND ended_at IS NULL').run(w.c.now);
  w.s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('wp','N-1','p1','waiting_start','waiting_start','t','Waiting for its turn.','template',?)").run(w.c.now);
  w.finish(must(w.claim()), BUILD_OK);
  w.finish(must(w.claim()), CHECKS_FAILED);
  const task = w.task();
  assert.equal(task.stage, 'held'); assert.equal(task.attempts_count, 4);
  const open = w.questions().filter((q) => q.state === 'open');
  assert.equal(open.length, 1); assert.equal(open[0].body_code, 'question_attempts_cap', 'the plain cap question, not another split');
  assert.equal(w.roleJobs().length, 1);
  assert.equal(w.claim(), null);
});

test('a task that is dropped while the product manager works is left alone', (t) => {
  const w = world(); t.after(w.s.close);
  const job = takeSplitJob(w);
  w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  w.s.db.prepare('UPDATE phases SET ended_at=? WHERE task_id=\'N-1\' AND ended_at IS NULL').run(w.c.now);
  w.finish(job, ok(answer(two())));
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 1);
  assert.equal(w.questions().length, 0);
});

test('a task the owner took for themselves is not split: the cap asks the question as before', (t) => {
  const w = world(); t.after(w.s.close);
  // The owner takes it while the last try runs.
  for (let i = 0; i < 2; i++) { w.finish(must(w.claim()), BUILD_OK); w.finish(must(w.claim()), CHECKS_FAILED); }
  w.finish(must(w.claim()), BUILD_OK);
  w.s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-1'").run();
  w.finish(must(w.claim()), CHECKS_FAILED);
  assert.equal(w.task().stage, 'held');
  const q = w.questions();
  assert.equal(q.length, 1); assert.equal(q[0].body_code, 'question_attempts_cap');
  assert.equal(w.openPhase()[0].cause_code, 'held');
  assert.equal(w.claim(), null);
  assert.equal(w.roleJobs().length, 0, 'no split job');
});

test('a task the owner takes while it waits for its split is not given to the product manager, and goes on when handed back', (t) => {
  const w = world(); t.after(w.s.close);
  useUpTheTries(w);
  w.s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-1'").run();
  assert.equal(w.claim(), null, 'neither a split job nor a build');
  assert.equal(w.roleJobs().length, 0);
  assert.equal(w.questions().length, 0);
  const phase = w.openPhase();
  assert.equal(phase.length, 1, 'it still waits with a cause'); assert.equal(phase[0].cause_code, 'split_waiting');
  assert.equal(w.task().stage, 'held');
  // Handed back to the lead, the split goes ahead.
  w.s.db.prepare("UPDATE tasks SET assignee_owner=0 WHERE id='N-1'").run();
  assert.equal((must(w.claim()).payload as RolePayload).role_name, 'split');
});

test('a task the owner takes while the product manager is splitting it is neither cut up nor given out', (t) => {
  const w = world(); t.after(w.s.close);
  const job = takeSplitJob(w);
  w.s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-1'").run();
  w.finish(job, ok(answer(two())));
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 1, 'no part was made');
  const task = w.task();
  assert.equal(task.stage, 'held'); assert.equal(task.assignee_owner, 1);
  assert.equal(w.events('split').length, 0);
  assert.equal(w.questions().length, 0);
  assert.equal(w.openPhase().length, 1, 'it still waits with a cause');
  assert.equal(w.claim(), null, 'nothing is given out');
  // An answer that cannot be used does not ask the owner about a task they said they will do themselves, either.
  const w2 = world(); t.after(w2.s.close);
  const job2 = takeSplitJob(w2);
  w2.s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-1'").run();
  w2.finish(job2, ok({ can_split: false, reason: 'No.', children: [] }));
  assert.equal(w2.questions().length, 0);
  assert.equal(w2.claim(), null);
});

test('the flow decides by the policy: canSplit holds the task, absent or false asks', () => {
  const task = { id: 'N-1', stage: 'tests' as const, attemptsCount: 2, solo: false };
  const attempt = { id: 'a3', n: 3 };
  const failed = { type: 'checks_done' as const, result: { outcome: 'failed' as const, failed: { cmd: 'npm test', exit: 1, output_tail: '' } } };
  const base: FlowPolicy = { projectStage: 'development', maxAttempts: 3 };
  const split = next(task, attempt, failed, { ...base, canSplit: true })!;
  assert.equal(split.stage, 'held'); assert.equal(split.question, undefined);
  assert.deepEqual(split.phase, { phase: 'held', cause: { code: 'split_waiting', params: { n: 3 } } });
  assert.equal(split.task.attemptsCount, 3);
  assert.deepEqual(split.events.map((e) => e.kind), ['moved']);
  for (const policy of [base, { ...base, canSplit: false }]) {
    const asked = next(task, attempt, failed, policy)!;
    assert.equal(asked.question?.body.code, 'question_attempts_cap');
    assert.equal(asked.phase?.cause?.code, 'held');
  }
  // Below the cap, the policy changes nothing.
  const early = next({ ...task, attemptsCount: 0 }, attempt, failed, { ...base, canSplit: true })!;
  assert.equal(early.stage, 'ready'); assert.equal(early.question, undefined);
});

test('every new code has both wordings, and its plain text has no backtick, id or path', () => {
  const sets = [
    { n: 3, part: 2, problem: 'missing', a: 1, b: 2, min: 2, max: 5, parts: 2, keys: 'N-2, N-3', titles: '"Add the reading", "Show it"', last: 'Attempt 3 failed: npm test (exit 1)', reason: 'The product manager says the task cannot be split into separate parts.', detail: 'split answer: can_split is false' },
    {},
    { n: 'x', part: 'y', problem: 'constructor', a: -1 },
  ];
  assert.ok(SPLIT_CODES.length >= 10);
  for (const code of SPLIT_CODES) {
    assert.ok(isWordCode(code), code);
    for (const params of sets) {
      const w = words(code, params);
      assert.equal(w.code, code);
      assert.ok(w.tech.trim() && w.plain.trim(), `${code}: both wordings`);
      assert.notEqual(w.tech, w.plain, `${code}: two different texts`);
      assert.match(w.plain, /^[A-Z"]/, code); assert.match(w.plain, /[.!?]$/, code);
      assert.doesNotMatch(w.plain, /`/, `${code}: a backtick`);
      assert.doesNotMatch(w.plain, /\b[A-Z]{1,3}-\d+\b/, `${code}: an id`);
      assert.doesNotMatch(w.plain, /[A-Za-z0-9_.]\/[A-Za-z0-9_.]|\.\/|~\//, `${code}: a path`);
      assert.doesNotMatch(w.plain, /\b(undefined|null|NaN)\b|\[object/, code);
    }
  }
  // The refusals name the part.
  assert.match(words('split_part_title', { part: 2, problem: 'missing' }).plain, /part 2 has no title\.$/);
  assert.match(words('split_part_checks', { part: 2, problem: 'none' }).plain, /part 2 has no checks\.$/);
  assert.match(words('split_part_files', { part: 2, problem: 'none' }).plain, /part 2 names no files\.$/);
  assert.match(words('split_overlap', { a: 1, b: 2 }).plain, /part 1 and part 2/);
  assert.match(words('split_waiting', { n: 3 }).tech, /3 counted attempts/);
});
