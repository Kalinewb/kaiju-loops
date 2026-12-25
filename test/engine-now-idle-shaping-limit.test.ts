// Now's idle line when only ideas are open and a usage limit of the product manager's AI provider holds them, although no
// wait of the limit is recorded on them: it says what the task's detail and Ask say, with the time. Worked out when read.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { AskAnswer } from '../shared/ask.ts';
import type { Words } from '../shared/api.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { ClaimedJob, FinishRequest } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const RESET = T0 + 90 * 60_000;
const LIMIT: FinishRequest = { result: { outcome: 'limit', limit: { window: 'five_hour', resets_at: RESET, tech: 'five_hour limit' }, detail: 'limit' } };
const WAIT = "Waiting for the AI plan's usage limit to reset at 11:30.";

const both = ({ tech, plain }: Words) => ({ tech, plain });
const nothing = both(words('idle_nothing_ready'));

/** A running loop whose product manager works with Claude Code; N-1 is ready, or merged with `build: false`. */
async function world(t: TestContext, { build = false, engineer = 'claude-code' } = {}) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine, { engineersMax: 5 });
  s.db.exec("UPDATE projects SET setup_state='ready'");
  const merge = () => s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  if (!build) merge();
  for (const kind of ['claude-code', 'codex-cli']) s.db.prepare('INSERT INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(`v-${kind}`, kind, kind, T0);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('e1','p1','engineer','Engineer',?)").run(`v-${engineer}`);
  s.db.prepare("UPDATE tasks SET assignee_person_id='e1' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort) VALUES ('pm1','p1','pm','Product manager','v-claude-code','strong','high')").run();
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob) => finishWork(ctx, machine, job.id, LIMIT);
  /** Sends an idea; returns its task. */
  const send = async () => {
    c.tick();
    const r = await s.call('POST', '/api/ideas', { text: 'Export the notes', project: 'N' });
    assert.equal(r.status, 201);
    return one<{ id: string }>(s.db, 'SELECT id FROM tasks WHERE source_ref=?', r.json.id).id;
  };
  /** An idea's shaping run ends in the limit. */
  const limitedShaping = async () => {
    const task = await send();
    const job = claim()!;
    assert.equal(job.payload.kind, 'role');
    finish(job);
    return task;
  };
  /** The build of N-1 ends in the limit. */
  const limitedBuild = () => {
    const job = claim()!;
    assert.equal(job.payload.kind, 'build');
    finish(job);
  };
  const now = async (project?: string) => {
    const r = await s.call('GET', `/api/now?since=0${project ? `&project=${project}` : ''}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).figures;
  };
  const idle = async (project?: string) => both((await now(project)).idle);
  const detail = async (id: string) => both((await s.call('GET', `/api/tasks/${id}`)).json.status as Words);
  const ask = async (id: string) => {
    const r = await s.call('GET', '/api/ask?q=waiting&since=0');
    const group = (r.json as AskAnswer).groups.find((g) => g.tasks.some((x) => x.id === id));
    return group && both(group.text);
  };
  /** The idle line names the limit, in the words of the task's detail and of its group in Ask. */
  const namesLimit = async (task: string) => {
    const line = await idle();
    assert.equal(line.plain, WAIT);
    assert.deepEqual(await detail(task), line);
    assert.deepEqual(await ask(task), line);
  };
  /** No wait of a limit is recorded on the task, so only the working out can name it. */
  const unrecorded = (task: string) =>
    assert.equal(all(s.db, "SELECT * FROM phases WHERE task_id=? AND cause_code='waiting_limit'", task).length, 0);
  return { s, c, claim, finish, merge, send, limitedShaping, limitedBuild, now, idle, detail, namesLimit, unrecorded };
}

test('(1) after a shaping run hit the limit, the idle line names it and the time', async (t) => {
  const w = await world(t);
  await w.limitedShaping();
  const later = await w.send();
  w.unrecorded(later);
  await w.namesLimit(later);
  assert.equal((await w.idle()).tech, words('waiting_limit', { window: 'five_hour', until: '11:30' }).tech);
});

test('(2) the same when a build of the same provider hit the limit and has since been merged', async (t) => {
  const w = await world(t, { build: true });
  w.limitedBuild();
  w.merge();
  const task = await w.send();
  w.unrecorded(task);
  await w.namesLimit(task);
});

test('(3) a limit on another provider keeps the line', async (t) => {
  const w = await world(t, { build: true, engineer: 'codex-cli' });
  w.limitedBuild();
  w.merge();
  await w.send();
  assert.deepEqual(await w.idle(), nothing);
});

test('(4) the limit is named until its reset and not at it', async (t) => {
  const w = await world(t, { build: true });
  w.limitedBuild();
  w.merge();
  const task = await w.send();
  w.c.now = RESET - 1;
  await w.namesLimit(task);
  w.c.now = RESET;
  assert.deepEqual(await w.idle(), nothing);
});

test('(5) a second project whose idea nothing holds keeps the line; the first alone names the limit', async (t) => {
  const w = await world(t);
  await w.limitedShaping();
  await w.send();
  const other = joinMachine(w.s.db, 'Desktop').machine_id;
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(other, T0);
  w.s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  const limited = await w.now();
  assert.equal(limited.idle.plain, WAIT, 'with nothing of the second project open, the first is named');
  assert.equal(limited.idleProject?.tech, 'N');

  addTask(w.s.db, 'M-1', 9);
  w.s.db.prepare("UPDATE tasks SET project_id='p2', stage='triage' WHERE id='M-1'").run();
  assert.deepEqual(await w.idle(), nothing);
  assert.equal((await w.idle('p1')).plain, WAIT);
});

test('(6) while the product manager is shaping on a computer that answers, the line says so', async (t) => {
  const w = await world(t, { build: true });
  w.s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
  await w.send();
  assert.equal(w.claim()!.payload.kind, 'role');
  w.s.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
  w.limitedBuild();
  w.merge();
  await w.send();
  assert.deepEqual(await w.idle(), both(words('idle_shaping')));
});

test('(7) a ready task, started work and an idea the owner keeps leave the line as it was', async (t) => {
  const w = await world(t);
  await w.limitedShaping();
  const task = await w.send();

  addTask(w.s.db, 'N-90', 90);
  assert.deepEqual(await w.idle(), both(words('waiting_start')));
  w.s.db.prepare("UPDATE tasks SET stage='merging' WHERE id='N-90'").run();
  assert.deepEqual(await w.idle(), nothing);

  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-90'").run();
  w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE stage='triage' AND id<>?").run(task);
  await w.namesLimit(task);
  w.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(task);
  assert.deepEqual(await w.idle(), nothing);
});

test('(8) reading writes nothing', async (t) => {
  const w = await world(t);
  await w.limitedShaping();
  const task = await w.send();
  const written = () => ['tasks', 'phases', 'events', 'changes', 'jobs', 'machines'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`));
  const before = written();
  for (let i = 0; i < 3; i++) await w.namesLimit(task);
  assert.deepEqual(written(), before);
});
