// The start talk in the engine (server/engine/start-job.ts): a round of questions is queued for a machine, handed out by
// claimWork although no loop is running, and its answer is read from the job rows. It starts nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { setPhase, getTask } from '../server/engine/apply.ts';
import { providerHolds } from '../server/engine/hold.ts';
import { saveProviderKey } from '../server/engine/keys.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { MAX_ANSWER, MAX_IDEA, START_SCHEMA } from '../server/engine/roles/start.ts';
import { makeStartJob, startTalk } from '../server/engine/start-job.ts';
import type { StartTalkInput } from '../server/engine/start-job.ts';
import { Outbox } from '../server/engine/context.ts';
import type { ClaimedJob, JobPayload, JobResult, StartPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const RESET = T0 + 90 * 60_000; // 11:30
const IDEA = 'A place for my recipes';
const KEY = 'not-a-real-key';
const PAIR = { question: 'Who uses it?', answer: 'Me and my family.' };
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const ASKS: JobResult = { outcome: 'ok', answer: { questions: ['Who uses it?', 'On what do they use it?'], summary: null } };
const GIVES: JobResult = { outcome: 'ok', answer: { questions: [], summary: SUMMARY } };
const LIMIT: JobResult = { outcome: 'limit', limit: { window: 'five_hour', resets_at: RESET, tech: 'the provider said: limit' } };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };

type Models = { id: string; tier: string }[];
const MODELS: Models = [{ id: 'm-strong', tier: 'strong' }, { id: 'm-small', tier: 'small' }];

/** A ready machine and a project that is still being set up (id `new`), with no provider yet. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machine = (name: string, state = 'ready') => {
    const id = joinMachine(s.db, name).machine_id;
    s.db.prepare('UPDATE machines SET state=?, engineer_slots=3, test_slots=3 WHERE id=?').run(state, id);
    return id;
  };
  const machineId = machine('Laptop');
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('new','RB','Recipe box',?)").run(T0);
  s.db.prepare("INSERT INTO loops (project_id) VALUES ('new')").run();
  /** An address provider; `key`, `url` and `models` leave out what it lacks. */
  const api = (id: string, o: { url?: string | null; key?: boolean; models?: Models; at?: number } = {}) => {
    s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,'openai-compat',?,?,?,?)")
      .run(id, id, o.url === undefined ? `http://127.0.0.1:1111/${id}` : o.url, JSON.stringify(o.models ?? MODELS), o.at ?? T0);
    if (o.key !== false) saveProviderKey(s.dir, id, KEY);
  };
  /** A command-line provider; `ok` is what the machine reported, null when it reported nothing. */
  const cli = (id: string, ok: boolean | null = true, models: Models = [], on = machineId) => {
    s.db.prepare("INSERT OR IGNORE INTO providers (id, kind, name, models, created_at) VALUES (?,'claude-code',?,?,?)").run(id, id, JSON.stringify(models), T0);
    if (ok !== null) s.db.prepare('INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,?,?)').run(on, id, ok ? 1 : 0);
  };
  const talk = (o: Partial<StartTalkInput> = {}, projectId = 'new') => makeStartJob(ctx, new Outbox(), projectId, { idea: IDEA, answered: [], ...o });
  const claim = (on = machineId) => claimWork(ctx, on, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  const view = () => startTalk(s.db, 'new');
  const jobs = () => all(s.db, 'SELECT * FROM jobs').length;
  /** A round that was asked, handed out and answered. */
  const round = (result: JobResult, o: Partial<StartTalkInput> = {}) => {
    c.tick();
    assert.equal(talk(o).ok, true);
    const job = claim()!;
    finish(job, result);
    return job;
  };
  /** The talk started nothing: no task, attempt, goal or other job for the project, and its loop is as it was. */
  const nothingElse = () => {
    for (const table of ['tasks', 'goals']) assert.equal(all(s.db, `SELECT 1 FROM ${table} WHERE project_id='new'`).length, 0, table);
    assert.equal(all(s.db, "SELECT 1 FROM attempts a JOIN tasks x ON x.id=a.task_id WHERE x.project_id='new'").length, 0);
    assert.equal(all(s.db, "SELECT 1 FROM jobs WHERE project_id='new' AND (kind<>'role' OR json_extract(payload,'$.role_name')<>'start' OR task_id IS NOT NULL)").length, 0);
    assert.equal(one<{ state: string }>(s.db, "SELECT state FROM loops WHERE project_id='new'").state, 'setting_up');
    assert.equal(one<{ setup_state: string }>(s.db, "SELECT setup_state FROM projects WHERE id='new'").setup_state, 'setting_up');
  };
  return { s, c, ctx, machineId, machine, api, cli, talk, claim, finish, view, jobs, round, nothingElse };
}
type World = ReturnType<typeof world>;

const startOf = (job: ClaimedJob | null) => job?.payload as unknown as StartPayload | undefined;
const roleNameOf = (job: ClaimedJob | null) => (job?.payload as unknown as { role_name?: string } | undefined)?.role_name;

test('a project with no talk has nothing to show', (t) => {
  const w = world(t);
  assert.deepEqual(w.view(), { state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 });
});

test('a queued talk is handed out on a project that is still setting up, with the provider\'s connection', (t) => {
  const w = world(t);
  w.api('pv-api');
  const made = w.talk();
  assert.equal(made.ok, true);
  assert.equal(w.view().state, 'waiting');
  assert.equal(w.view().idea, IDEA);
  const job = w.claim()!;
  assert.equal(job.id, made.ok && made.jobId);
  assert.deepEqual(job.connection, { base_url: 'http://127.0.0.1:1111/pv-api', api_key: KEY });
  const p = startOf(job)!;
  assert.equal(p.role_name, 'start');
  assert.equal(p.person_id, null);
  assert.equal(p.provider_id, 'pv-api');
  assert.equal(p.project.id, 'new');
  assert.deepEqual(p.role, { provider_kind: 'openai-compat', model: 'm-small', tier: 'small', effort: 'low' });
  assert.equal(p.max_seconds, 180);
  assert.equal(p.max_usd, 0.5);
  assert.deepEqual(p.schema, START_SCHEMA);
  assert.deepEqual(p.talk, { idea: IDEA, answered: [] });
  assert.match(p.prompt, /round 1\./);
  assert.ok(p.prompt.includes(IDEA));
  assert.equal(w.view().state, 'thinking');
  assert.ok(!JSON.stringify(all(w.s.db, 'SELECT * FROM jobs')).includes(KEY), 'the key is never stored');
  assert.equal(w.claim(), null);
  w.nothingElse();
});

test('a talk is handed out before a ready build of another project', (t) => {
  const w = world(t);
  seedProject(w.s.db, w.machineId);
  w.api('pv-api');
  w.talk();
  assert.equal(roleNameOf(w.claim()), 'start');
  assert.equal((w.claim()!.payload as unknown as JobPayload).kind, 'build');
});

test('a talk is handed out before a waiting review', (t) => {
  const w = world(t);
  seedProject(w.s.db, w.machineId);
  w.api('pv-api');
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  w.talk();
  assert.equal(roleNameOf(w.claim()), 'start');
  assert.equal((w.claim()!.payload as unknown as JobPayload).kind, 'review');
});

test('a talk waits only for a free engineer slot', (t) => {
  const w = world(t);
  w.api('pv-api');
  w.talk();
  assert.equal(claimWork(w.ctx, w.machineId, { free_engineer_slots: 0, free_test_slots: 1 }), null);
  assert.equal(w.view().state, 'waiting');
  assert.equal(roleNameOf(w.claim()), 'start');
});

test('the cheapest listed model is used', (t) => {
  const cases: [string, (w: World) => void, string | null][] = [
    ['an address with no small model', (w) => w.api('a', { models: [{ id: 'm-strong', tier: 'strong' }, { id: 'm-mid', tier: 'standard' }] }), 'm-mid'],
    ['an address with only a strong model', (w) => w.api('a', { models: [{ id: 'm-strong', tier: 'strong' }] }), 'm-strong'],
    ['a command-line provider with a small model', (w) => w.cli('c', true, MODELS), 'm-small'],
    ['a command-line provider that lists none', (w) => w.cli('c'), null],
  ];
  for (const [name, add, model] of cases) {
    const w = world(t);
    add(w);
    w.talk();
    const role = startOf(w.claim())!.role;
    assert.equal(role.model, model, name);
    assert.equal(role.tier, 'small', name);
  }
});

test('a command-line provider the machine reported as working needs no connection', (t) => {
  const w = world(t);
  w.cli('pv-cli');
  w.talk();
  const job = w.claim()!;
  assert.equal(job.connection, undefined);
  assert.equal(startOf(job)!.role.provider_kind, 'claude-code');
});

test('no job is queued without a machine that can be used', (t) => {
  for (const state of ['offline', 'asleep']) {
    const w = world(t);
    w.api('pv-api');
    w.s.db.prepare('UPDATE machines SET state=?').run(state);
    assert.deepEqual(w.talk(), { ok: false, missing: 'machine' }, state);
    assert.equal(w.jobs(), 0);
  }
  const w = world(t);
  w.api('pv-api');
  w.s.db.prepare("UPDATE machines SET state='offline'").run();
  w.s.db.prepare("INSERT INTO machines (id, name, state) VALUES ('sample-machine','Sample','ready')").run();
  assert.deepEqual(w.talk(), { ok: false, missing: 'machine' }, 'a sample machine does no real work');
  assert.equal(w.jobs(), 0);
});

test('no job is queued without a provider that can be used', (t) => {
  const cases: [string, (w: World) => void][] = [
    ['none at all', () => {}],
    ['an address with no address', (w) => w.api('a', { url: null })],
    ['an address that is blank', (w) => w.api('a', { url: '  ' })],
    ['an address with no key', (w) => w.api('a', { key: false })],
    ['an address with no model', (w) => w.api('a', { models: [] })],
    ['a command-line one that does not work', (w) => w.cli('c', false)],
    ['a command-line one the machine never reported', (w) => w.cli('c', null)],
    ['a command-line one that works on another machine only', (w) => w.cli('c', true, [], w.machine('Other', 'offline'))],
    ['only sample ones', (w) => { w.api('sample-api'); w.cli('sample-cli'); }],
  ];
  for (const [name, add] of cases) {
    const w = world(t);
    add(w);
    assert.deepEqual(w.talk(), { ok: false, missing: 'provider' }, name);
    assert.equal(w.jobs(), 0, name);
    assert.equal(w.view().state, 'none', name);
    w.nothingElse();
  }
});

test('the project\'s own machine is used when it can be, else the first that can', (t) => {
  for (const [own, expected] of [['ready', 'own'], ['running', 'own'], ['offline', 'first']] as const) {
    const w = world(t);
    const ownId = w.machine('Desktop', own);
    w.s.db.prepare("UPDATE projects SET machine_id=? WHERE id='new'").run(ownId);
    w.api('pv-api');
    w.talk();
    assert.equal(one<{ machine_id: string }>(w.s.db, 'SELECT machine_id FROM jobs').machine_id, expected === 'own' ? ownId : w.machineId, own);
  }
});

test('the answer can be questions or a summary', (t) => {
  const w = world(t);
  w.api('pv-api');
  w.round(ASKS);
  assert.deepEqual(w.view(), { state: 'questions', idea: IDEA, answered: [], questions: ['Who uses it?', 'On what do they use it?'], summary: null, failure: null, cost_usd: 0 });
  w.nothingElse();
  w.round(GIVES, { answered: [PAIR] });
  assert.deepEqual(w.view(), { state: 'summary', idea: IDEA, answered: [PAIR], questions: [], summary: SUMMARY, failure: null, cost_usd: 0 });
  w.nothingElse();
  assert.ok(w.ctx.seen.some((m) => m.topic === 'loops'), 'the open screens are told');
});

/** The view of a failed round: the code, with the wordings of that code and nothing the model wrote in the plain one. */
function assertFailed(w: World, code: string, name = code) {
  const v = w.view();
  assert.equal(v.state, 'failed', name);
  assert.equal(v.failure?.code, code, name);
  assert.ok(v.failure!.tech.trim(), name);
  assert.ok(v.failure!.plain.trim(), name);
  assert.notEqual(v.failure!.plain, words('no_such_code').plain, name);
  assert.equal(v.idea, IDEA, name);
  assert.deepEqual(v.questions, [], name);
  assert.equal(v.summary, null, name);
  w.nothingElse();
  return v.failure!;
}

test('an answer that cannot be used is a failure with both wordings', (t) => {
  const cases: [string, JobResult, string][] = [
    ['no answer', { outcome: 'ok' }, 'start_unreadable'],
    ['not the shape', { outcome: 'ok', answer: { text: 'hello' } }, 'start_unreadable'],
    ['too many questions', { outcome: 'ok', answer: { questions: ['1?', '2?', '3?', '4?'], summary: null } }, 'start_questions'],
    ['half a summary', { outcome: 'ok', answer: { questions: [], summary: { name: 'x' } } }, 'start_summary'],
    ['an error', { outcome: 'error', detail: 'it took too long' }, 'start_talk_failed'],
    ['the machine could not run it', { outcome: 'env_failed', detail: 'no sandbox here' }, 'start_talk_machine'],
  ];
  for (const [name, result, code] of cases) {
    const w = world(t);
    w.api('pv-api');
    w.round(result);
    const failure = assertFailed(w, code, name);
    assert.ok(!failure.plain.includes('sandbox') && !failure.plain.includes('too long'), name);
    if ('detail' in result && result.detail) assert.ok(failure.tech.includes(result.detail as string), name);
  }
});

test('a usage limit is a failure that says when to try again', (t) => {
  const w = world(t);
  w.api('pv-api');
  w.round(LIMIT);
  assert.match(assertFailed(w, 'start_talk_limit').plain, /after 11:30\.$/);
});

test('a job that failed is a failure', (t) => {
  const w = world(t);
  w.api('pv-api');
  w.talk();
  finishWork(w.ctx, w.machineId, w.claim()!.id, { error: 'the runner broke' });
  assert.ok(assertFailed(w, 'start_talk_failed').tech.includes('the runner broke'));
});

test('a lost lease is a failure', (t) => {
  const w = world(t);
  w.api('pv-api');
  w.talk();
  w.claim();
  w.c.tick(w.ctx.leaseMs + 1);
  assert.equal(expireLeases(w.ctx).length, 1);
  assertFailed(w, 'start_talk_lost');
  assert.equal(w.claim(), null, 'it is not asked again by itself');
});

test('the third round takes only a summary, and a round tried again keeps its number', (t) => {
  const w = world(t);
  w.api('pv-api');
  const roundIn = (job: ClaimedJob) => Number(/this is round (\d)\./.exec(startOf(job)!.prompt)![1]);
  const two = { answered: [PAIR] };
  const three = { answered: [PAIR, PAIR] };
  assert.equal(roundIn(w.round(ASKS)), 1);
  assert.equal(roundIn(w.round({ outcome: 'error' }, two)), 2);
  assert.equal(roundIn(w.round(ASKS, two)), 2);
  assert.equal(w.view().state, 'questions');
  assert.equal(roundIn(w.round(ASKS, three)), 3);
  assertFailed(w, 'start_summary', 'no more questions are taken');
  assert.equal(roundIn(w.round(GIVES, three)), 3);
  assert.equal(w.view().state, 'summary');
  assert.equal(roundIn(w.round(ASKS)), 1, 'a new talk starts again');
});

test('the cost of every round is added up, and each run is kept under the provider the job names', (t) => {
  const w = world(t);
  // The oldest provider of the kind has no key, so the job goes to the newer one and the cost must follow it.
  w.api('pv-old', { key: false, at: T0 - 1 });
  w.api('pv-api');
  const run = (cost: number) => {
    w.c.tick();
    w.talk();
    const job = w.claim()!;
    storeEvents(w.ctx, w.machineId, job.id, [{
      id: randomUUID(), kind: 'model_run',
      data: { role: 'pm', provider_kind: 'openai-compat', model_id: 'm-small', effort: 'low', started_at: T0, ended_at: T0 + 1, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
    }]);
    w.finish(job, ASKS);
  };
  run(0.02);
  run(0.03);
  assert.ok(Math.abs(w.view().cost_usd - 0.05) < 1e-9);
  assert.deepEqual(all(w.s.db, 'SELECT provider_id, person_id, project_id FROM model_runs'), [1, 2].map(() => ({ __proto__: null, provider_id: 'pv-api', person_id: null, project_id: 'new' })));
});

test('a limit of a talk holds its own provider only, not every provider of the kind', (t) => {
  const w = world(t);
  seedProject(w.s.db, w.machineId, { engineersMax: 3, files: ['one'] });
  w.api('pv-a', { at: T0 - 1 });
  w.api('pv-b');
  for (const [id, provider] of [['eng-a', 'pv-a'], ['eng-b', 'pv-b']]) {
    w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES (?,'p1','engineer',?,?)").run(id, id, provider);
  }
  const give = (task: string, person: string) => w.s.db.prepare("UPDATE tasks SET assignee_person_id=?, assign_mode='manual' WHERE id=?").run(person, task);
  give('N-1', 'eng-a');
  addTask(w.s.db, 'N-2', 2, { files: ['two'] });
  give('N-2', 'eng-b');
  const job = w.round(LIMIT);
  assert.equal(startOf(job)!.provider_id, 'pv-a');
  assert.deepEqual(providerHolds(w.s.db, w.machineId, w.c.now).map((h) => [h.provider, h.providerId, h.until]), [['openai-compat', 'pv-a', RESET]]);
  assert.equal((w.claim()!.payload as unknown as { task: { id: string } }).task.id, 'N-2');
  assert.equal(w.claim(), null);
  assert.equal(one<{ cause_code: string }>(w.s.db, "SELECT cause_code FROM phases WHERE task_id='N-1' AND ended_at IS NULL").cause_code, 'waiting_limit');
  // The next try goes to the provider that is free.
  w.c.tick();
  w.talk();
  assert.equal(one<{ id: string }>(w.s.db, "SELECT json_extract(payload,'$.provider_id') AS id FROM jobs WHERE state='queued' AND kind='role'").id, 'pv-b');
});

test('an empty idea, and an idea or an answer that is too long, are never queued', (t) => {
  const w = world(t);
  w.api('pv-api');
  for (const bad of [{ idea: '  ' }, { idea: 'x'.repeat(MAX_IDEA + 1) }, { answered: [{ question: 'Who?', answer: 'x'.repeat(MAX_ANSWER + 1) }] }]) {
    assert.throws(() => w.talk(bad), /start talk/);
  }
  assert.throws(() => w.talk({}, 'no-such-project'), /start talk/);
  assert.equal(w.jobs(), 0);
});

/** The three other role jobs, each of a running loop, with what its own handler does with the answer. */
const OTHERS = [
  {
    name: 'triage', role: 'pm', template: 'product-manager',
    prepare: (w: World) => { w.s.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-1'").run(); },
    answer: { decision: 'now', size: 'S', risk: 'low', priority: 'high', priority_reason: 'It is asked for.', goal: '', checks: [{ cmd: 'true', expect: 'exit0' }], files: ['a.txt'] },
    handled: (w: World) => assert.equal(getTask(w.s.db, 'N-1')!.stage, 'ready'),
  },
  {
    name: 'split', role: 'split', template: 'product-manager',
    prepare: (w: World) => {
      w.s.db.prepare("UPDATE tasks SET stage='held', attempts_count=3 WHERE id='N-1'").run();
      setPhase(w.s.db, getTask(w.s.db, 'N-1')!, { phase: 'held', cause: { code: 'split_waiting', params: { n: 3 } } }, w.c.now);
    },
    answer: {
      can_split: true, reason: 'Two parts.',
      children: ['a', 'b'].map((f) => ({ title: `Part ${f}`, body: `Do part ${f}.`, checks: [{ cmd: 'true', expect: 'exit0' }], files: [`${f}.txt`] })),
    },
    handled: (w: World) => assert.equal(all(w.s.db, "SELECT 1 FROM tasks WHERE project_id='p1'").length, 3),
  },
  {
    name: 'lead', role: 'lead', template: 'lead',
    prepare: (w: World) => {
      w.s.db.prepare("UPDATE people SET runs='every_minutes', runs_arg=10 WHERE id='boss'").run();
      w.s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
    },
    answer: { updates: [{ id: 'N-1', why: 'It matters most.', priority: 'critical' }] },
    handled: (w: World) => assert.equal(getTask(w.s.db, 'N-1')!.priority, 'critical'),
  },
] as const;

for (const other of OTHERS) {
  test(`a ${other.name} answer still reaches its own handler`, (t) => {
    const w = world(t);
    seedProject(w.s.db, w.machineId);
    w.s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('boss','p1',?,'Boss')").run(other.template);
    other.prepare(w);
    const job = w.claim()!;
    assert.equal(roleNameOf(job), other.role);
    w.finish(job, { outcome: 'ok', answer: other.answer });
    other.handled(w);
  });
}
