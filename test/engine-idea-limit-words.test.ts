// An idea that waits for the AI plan's usage limit says so, with the time, whichever work of the product manager's provider
// hit it: in the answers, on Plan, in the task's detail and in Ask. One the owner keeps says that. Nothing is stored for it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { LIMIT_FALLBACK_MS } from '../server/engine/hold.ts';
import { finishWork } from '../server/engine/report.ts';
import { setPhase } from '../server/engine/apply.ts';
import { words } from '../shared/words.ts';
import type { WordCode, WordParams } from '../shared/words.ts';
import type { ClaimedJob, FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const RESET = T0 + 90 * MIN;
const WAIT = "Waiting for the AI plan's usage limit to reset at 11:30.";
const SHAPES = "The product manager shapes it when the AI plan's usage limit resets at 11:30.";
const LATER = "The task is built once this project's loop runs.";
const limit = (resets_at?: number): FinishRequest => ({ result: { outcome: 'limit', limit: { window: 'five_hour', ...(resets_at === undefined ? {} : { resets_at }), tech: 'five_hour limit' }, detail: 'limit' } });

/** A running loop whose product manager and engineer work with Claude Code; N-1 is ready, or merged with `build: false`. */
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
  if (!build) s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  for (const kind of ['claude-code', 'codex-cli']) s.db.prepare('INSERT INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(`v-${kind}`, kind, kind, T0);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('e1','p1','engineer','Engineer',?)").run(`v-${engineer}`);
  s.db.prepare("UPDATE tasks SET assignee_person_id='e1' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort) VALUES ('pm1','p1','pm','Product manager','v-claude-code','strong','high')").run();
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, body: FinishRequest) => finishWork(ctx, machine, job.id, body);
  const taskOf = (idea: string) => one<{ id: string }>(s.db, 'SELECT id FROM tasks WHERE source_ref=?', idea).id;
  const send = async () => {
    c.tick();
    const r = await s.call('POST', '/api/ideas', { text: 'Export the notes', project: 'N' });
    assert.equal(r.status, 201);
    return { id: r.json.id as string, note: r.json.note as { code: string; tech: string; plain: string }, taskId: taskOf(r.json.id) };
  };
  const shape = async (id: string) => {
    s.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES (?,'p1','Show the battery',?)").run(id, c.tick());
    const r = await s.call('POST', `/api/ideas/${id}/shape`, {});
    assert.equal(r.status, 200);
    return { id, note: r.json.note as { code: string; tech: string; plain: string }, taskId: taskOf(id) };
  };
  const line = async (id: string) => (await s.call('GET', '/api/plan')).json.ideas.find((i: any) => i.id === id).status as { tech: string; plain: string };
  const detail = async (id: string) => (await s.call('GET', `/api/tasks/${id}`)).json.status as { tech: string; plain: string };
  const ask = async (id: string) => (await s.call('GET', '/api/ask?q=waiting&since=0')).json.groups.find((g: any) => g.tasks.some((x: any) => x.id === id))?.text as { tech: string; plain: string } | undefined;
  /** An idea's shaping run ends in the limit; returns that idea. */
  const limitedShaping = async (resets?: number) => {
    const idea = await send();
    const job = claim()!;
    assert.equal(job.payload.kind, 'role');
    finish(job, limit(resets));
    return idea;
  };
  /** The build of N-1 ends in the limit. */
  const limitedBuild = (resets?: number) => {
    const job = claim()!;
    assert.equal(job.payload.kind, 'build');
    finish(job, limit(resets));
  };
  /** Everything a person reads about this idea names the limit. */
  const namesLimit = async (idea: { id: string; taskId: string }) => {
    assert.equal((await line(idea.id)).plain, SHAPES);
    assert.equal((await detail(idea.taskId)).plain, WAIT);
    assert.equal((await ask(idea.taskId))?.plain, WAIT);
  };
  return { ...s, c, ctx, machine, claim, finish, send, shape, line, detail, ask, limitedShaping, limitedBuild, namesLimit };
}

type World = Awaited<ReturnType<typeof world>>;

async function answersNameTheLimit(w: World) {
  const sent = await w.send();
  assert.equal(sent.note.code, 'idea_saved_limit');
  assert.equal(sent.note.plain, `Saved. ${SHAPES}`);
  assert.equal(sent.note.tech, `idea ${sent.id} saved and waiting as ${sent.taskId} (triage): provider limit (five_hour) until 11:30`);
  const shaped = await w.shape('i1');
  assert.equal(shaped.note.code, 'idea_shape_limit');
  assert.equal(shaped.note.plain, SHAPES);
  assert.equal(shaped.note.tech, `idea i1 waiting as ${shaped.taskId} (triage): provider limit (five_hour) until 11:30`);
  await w.namesLimit(sent);
  await w.namesLimit(shaped);
}

test('(1) after a shaping run hit the limit, a sent and a shaped idea name it and the time everywhere', async (t) => {
  const w = await world(t);
  const first = await w.limitedShaping(RESET);
  await answersNameTheLimit(w);
  assert.equal((await w.detail(first.taskId)).plain, WAIT);
  const groups = (await w.call('GET', '/api/ask?q=waiting&since=0')).json.groups;
  assert.equal(groups.length, 1, 'the task that ran and the later ones are one group');
});

test('(2) a limit a build hit on the product manager\'s provider holds ideas too', async (t) => {
  const w = await world(t, { build: true });
  w.limitedBuild(RESET);
  await answersNameTheLimit(w);
});

test('(2) a limit on another provider changes nothing', async (t) => {
  const w = await world(t, { build: true, engineer: 'codex-cli' });
  w.limitedBuild(RESET);
  const sent = await w.send();
  assert.deepEqual(sent.note, words('idea_saved_shaping', { id: sent.id, taskId: sent.taskId }));
  assert.equal((await w.detail(sent.taskId)).plain, words('waiting_pm').plain);
  assert.match((await w.line(sent.id)).plain, /^Waiting for the product manager/);
});

test('(3) it is said until the reset, and at the reset the shaping job is given', async (t) => {
  const w = await world(t, { build: true });
  w.limitedBuild(RESET);
  w.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  const sent = await w.send();
  w.c.now = RESET - 1;
  await w.namesLimit(sent);
  assert.equal(w.claim(), null);
  w.c.now = RESET;
  assert.match((await w.line(sent.id)).plain, /^Waiting for the product manager/);
  assert.equal((await w.detail(sent.taskId)).plain, words('waiting_pm').plain);
  assert.notEqual((await w.ask(sent.taskId))?.plain, WAIT);
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'role');
  assert.equal(job.payload.task.id, sent.taskId);
});

test('(4) a limit without a time reads well and holds for the fallback', async (t) => {
  const w = await world(t);
  await w.limitedShaping();
  const hit = w.c.now;
  const sent = await w.send();
  assert.equal(sent.note.plain, "Saved. The product manager shapes it when the AI plan's usage limit resets.");
  assert.equal((await w.detail(sent.taskId)).plain, "Waiting for the AI plan's usage limit to reset.");
  w.c.now = hit + LIMIT_FALLBACK_MS - 1;
  assert.equal((await w.line(sent.id)).plain, "The product manager shapes it when the AI plan's usage limit resets.");
  w.c.now = hit + LIMIT_FALLBACK_MS;
  assert.match((await w.line(sent.id)).plain, /^Waiting for the product manager/);
});

test('(5) while the product manager has the task, the limit is not said', async (t) => {
  const w = await world(t, { build: true });
  w.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
  const sent = await w.send();
  assert.equal(w.claim()!.payload.kind, 'role');
  w.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
  w.limitedBuild(RESET);
  assert.equal((await w.detail(sent.taskId)).plain, words('status_triage').plain);
  assert.doesNotMatch((await w.line(sent.id)).plain, /usage limit/);
  assert.equal(await w.ask(sent.taskId), undefined);
});

test('(6) an away computer, a loop never started and stopped shaping keep their words', async (t) => {
  const w = await world(t);
  await w.limitedShaping(RESET);
  const sent = await w.send();

  w.db.prepare("UPDATE machines SET state='asleep', last_seen_at=?").run(T0);
  assert.match((await w.line(sent.id)).plain, /has not answered/);
  assert.match((await w.detail(sent.taskId)).plain, /Waits for the computer/);
  assert.equal((await w.send()).note.code, 'idea_saved_away');
  w.db.prepare("UPDATE machines SET state='ready'").run();

  setPhase(w.db, { id: sent.taskId, project_id: 'p1' }, { phase: 'waiting_start', cause: { code: 'triage_stopped', params: { n: 3, why: 'no checks', reason: 'It gave no checks.' } } }, w.c.now);
  const stopped = words('triage_stopped', { n: 3, why: 'no checks', reason: 'It gave no checks.' }).plain;
  assert.equal((await w.line(sent.id)).plain, stopped);
  assert.equal((await w.detail(sent.taskId)).plain, stopped);
  assert.equal((await w.ask(sent.taskId))?.plain, stopped);

  w.db.prepare("UPDATE loops SET state='setting_up'").run();
  const never = await w.send();
  assert.equal(never.note.code, 'idea_saved_waiting');
  assert.doesNotMatch((await w.line(never.id)).plain, /usage limit/);
  assert.doesNotMatch((await w.detail(never.taskId)).plain, /usage limit/);
});

test('(7) a paused loop\'s idea names the limit and that it is built later', async (t) => {
  const w = await world(t);
  await w.limitedShaping(RESET);
  w.db.prepare("UPDATE loops SET state='stopped'").run();
  const sent = await w.send();
  assert.equal(sent.note.code, 'idea_saved_limit');
  assert.equal(sent.note.plain, `Saved. ${SHAPES} ${LATER}`);
  assert.match(sent.note.tech, /until 11:30; the loop is paused$/);
  assert.equal((await w.line(sent.id)).plain, `${SHAPES} ${LATER}`);
});

test('(8) a task the owner keeps says so on Plan as in its detail, also with a limit and a stopped loop', async (t) => {
  const w = await world(t);
  await w.limitedShaping(RESET);
  const sent = await w.send();
  w.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(sent.taskId);
  const owner = words('assign_owner');
  for (const state of ['running', 'stopped', 'setting_up']) {
    w.db.prepare('UPDATE loops SET state=?').run(state);
    assert.deepEqual(await w.line(sent.id), { tech: owner.tech, plain: owner.plain });
    assert.deepEqual(await w.detail(sent.taskId), await w.line(sent.id));
    assert.equal((await w.ask(sent.taskId))?.plain, owner.plain);
  }
});

test('(9) asking many times writes no wait, event or undo line', async (t) => {
  const w = await world(t);
  await w.limitedShaping(RESET);
  const sent = await w.send();
  const counts = () => ['phases', 'events', 'changes', 'jobs'].map((table) => one<{ n: number }>(w.db, `SELECT count(*) AS n FROM ${table}`).n);
  const before = counts();
  for (let i = 0; i < 3; i++) await w.namesLimit(sent);
  assert.deepEqual(counts(), before);
});

test('the two codes have both wordings, and a provider with no AI plan is named', () => {
  for (const code of ['idea_saved_limit', 'idea_shape_limit'] as const satisfies readonly WordCode[]) {
    const params: WordParams = { id: 'i1', taskId: 'N-2', window: 'day', until: '14:00', provider: 'Local model' };
    assert.match(words(code, params).plain, /when Local model's usage limit resets at 14:00\./);
    assert.match(words(code, params).tech, /N-2 .*provider limit \(day\) until 14:00 · provider Local model$/);
  }
});
