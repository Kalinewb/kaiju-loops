// Now's idle line when the only thing that would set work going is the owner's answer: a task on hold with an open
// question under "Needs you" is said, after every other reason. Worked out when read.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { Words } from '../shared/api.ts';
import type { Cause } from '../shared/flow.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { QuestionChoice } from '../shared/questions.ts';
import type { ClaimedJob, FinishRequest } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const RETRY: QuestionChoice[] = [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }];
const APPROVE: QuestionChoice[] = [{ label: 'Merge it', action: 'approve', primary: true }];
const LIMIT: Cause = { code: 'waiting_limit', params: { window: 'week', until: '18:00' } };

/** A running loop on one computer and no ready task. */
async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const { machine_id: machine } = joinMachine(s.db);
  seedProject(s.db, machine);
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  await s.login();
  let seq = 0;
  const task = (stage: string, project = 'p1') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`] });
    s.db.prepare('UPDATE tasks SET project_id=?, stage=? WHERE id=?').run(project, stage, id);
    return id;
  };
  let asked = 0;
  const ask = (taskId: string | null, choices = RETRY, state = 'open', project = 'p1') => {
    const id = `q${++asked}`;
    s.db.prepare("INSERT INTO questions (id, kind, task_id, project_id, choices, state, created_at) VALUES (?,'question',?,?,?,?,?)")
      .run(id, taskId, project, JSON.stringify(choices), state, T0);
    return id;
  };
  /** A held task with its question. */
  const held = (project = 'p1', choices = RETRY) => { const id = task('held', project); ask(id, choices, 'open', project); return id; };
  return { s, c, machine, task, ask, held };
}
type World = Awaited<ReturnType<typeof world>>;

async function idle(w: World, project?: string): Promise<Words> {
  const res = await w.s.call('GET', `/api/now?since=0${project ? `&project=${project}` : ''}`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return (res.json as NowAnswer).figures.idle;
}

const both = ({ tech, plain }: Words) => ({ tech, plain });
const nothing = both(words('idle_nothing_ready'));
const needs = (n: number) => both(words('idle_needs_you', { n }));

test('the wording says how many wait, and reads well without a number', () => {
  assert.equal(words('idle_needs_you', { n: 1 }).plain, 'No task is ready to be built. 1 task waits for your answer under "Needs you".');
  assert.equal(words('idle_needs_you', { n: 3 }).plain, 'No task is ready to be built. 3 tasks wait for your answer under "Needs you".');
  assert.equal(words('idle_needs_you').plain, 'No task is ready to be built. Something waits for your answer under "Needs you".');
  assert.equal(words('idle_needs_you', { n: 3 }).tech, 'no ready task in a running loop · held by an open question: 3');
});

test('a split that stopped after three failures of the computer is said until the owner answers', async (t) => {
  const w = await world(t);
  const ctx = makeCtx(w.s.db, w.c);
  w.s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), w.c.now);
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',1)").run();
  addTask(w.s.db, 'N-9', 9, { files: ['server/*', 'web/*'] });
  w.c.tick(5000);
  const claim = (): ClaimedJob => {
    const job = claimWork(ctx, w.machine, { free_engineer_slots: 1, free_test_slots: 1 });
    assert.ok(job, 'a job was handed out');
    return job;
  };
  const finish = (body: FinishRequest) => finishWork(ctx, w.machine, claim().id, body);
  for (let i = 0; i < 3; i++) {
    finish({ result: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] } });
    finish({ result: { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } } });
  }
  for (let i = 0; i < 3; i++) {
    finish({ result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } });
    w.c.tick(5 * 60_000);
  }
  const line = await idle(w);
  assert.deepEqual(line, needs(1));
  const [q] = all<{ id: string }>(w.s.db, "SELECT id FROM questions WHERE state='open'");
  const res = await w.s.call('POST', `/api/questions/${q!.id}/answer`, { choice: 'Try again' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.notEqual((await idle(w)).tech, line.tech);
});

test('two held tasks give 2, and one task with two open questions counts once', async (t) => {
  const w = await world(t);
  const first = w.held();
  w.ask(first);
  assert.deepEqual(await idle(w), needs(1));
  w.held();
  assert.deepEqual(await idle(w), needs(2));
});

test("a finished change that waits for the owner's OK counts", async (t) => {
  const w = await world(t);
  w.held('p1', APPROVE);
  assert.deepEqual(await idle(w), needs(1));
});

test('closed questions, a question with no task, one that releases nothing and a held task without one do not count', async (t) => {
  const w = await world(t);
  w.ask(w.task('held'), RETRY, 'dismissed');
  w.ask(w.task('held'), RETRY, 'answered');
  w.ask(null);
  w.task('held');
  w.ask(w.task('held'), [{ label: 'Noted', action: 'dismiss' }]);
  w.ask(w.task('dropped'));
  assert.deepEqual(await idle(w), nothing);
});

test('every earlier reason keeps its own line, and so does started work', async (t) => {
  const cases: [string, (w: World) => Words][] = [
    ['ready', (w) => { w.task('ready'); return words('waiting_start'); }],
    ['shaping', (w) => {
      const id = w.task('triage');
      w.s.db.prepare(`INSERT INTO jobs (id, kind, project_id, task_id, payload, state, created_at) VALUES ('j1','role','p1',?,'{"role_name":"pm"}','leased',?)`).run(id, T0);
      return words('idle_shaping');
    }],
    ['usage limit', (w) => {
      const id = w.task('triage');
      setPhase(w.s.db, { id, project_id: 'p1' }, { phase: 'waiting_limit', cause: LIMIT }, w.c.now);
      return words('waiting_limit', LIMIT.params);
    }],
    ['stopped shaping', (w) => {
      const id = w.task('triage');
      setPhase(w.s.db, { id, project_id: 'p1' }, { phase: 'waiting_start', cause: { code: 'triage_stopped', params: {} } }, w.c.now);
      return words('idle_shaping_stopped', { other: id, otherTitle: `Task ${id}` });
    }],
    ['started work', (w) => { w.task('merging'); return words('idle_nothing_ready'); }],
  ];
  for (const [label, arrange] of cases) {
    const w = await world(t);
    w.held();
    const expected = arrange(w);
    assert.deepEqual(await idle(w), both(expected), label);
  }
});

test('a chosen project counts its own, and a project whose loops are stopped does not count', async (t) => {
  const w = await world(t);
  const other = joinMachine(w.s.db, 'Desktop').machine_id;
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(other, T0);
  w.s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  w.held();
  w.held('p2');
  w.held('p2');
  assert.deepEqual(await idle(w), needs(3));
  assert.deepEqual(await idle(w, 'p1'), needs(1));
  assert.deepEqual(await idle(w, 'p2'), needs(2));
  w.s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p2'").run();
  assert.deepEqual(await idle(w), needs(1));
  w.s.db.prepare("UPDATE loops SET state='stopped'").run();
  assert.deepEqual(await idle(w), both(words('idle_no_loop')));
});

test('reading writes nothing, and the plain text holds no id', async (t) => {
  const w = await world(t);
  w.held();
  const written = () => ['tasks', 'questions', 'phases', 'events', 'jobs', 'changes'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`));
  const before = written();
  const line = await idle(w);
  assert.deepEqual(written(), before);
  assert.doesNotMatch(line.plain, /N-\d|q\d|p1/);
});
