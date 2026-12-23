// A queued round of the start talk (server/engine/start-job.ts) says why it waits, and moves to another machine when its
// own has gone away (claim.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { Outbox } from '../server/engine/context.ts';
import { createJob, leaseJob } from '../server/engine/jobs.ts';
import { saveProviderKey } from '../server/engine/keys.ts';
import { finishWork } from '../server/engine/report.ts';
import { addLiveSample } from '../server/engine/sample-live.ts';
import { addSampleProjects, readSampleMarker } from '../server/engine/sample-projects.ts';
import { makeStartJob, startTalk } from '../server/engine/start-job.ts';
import type { StartTalkInput } from '../server/engine/start-job.ts';
import type { ClaimedJob, JobResult, StartPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, all, clock, joinMachine, makeCtx, one } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const IDEA = 'A place for my recipes';
const KEY = 'not-a-real-key';
const PAIR = { question: 'Who uses it?', answer: 'Me and my family.' };
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const ASKS: JobResult = { outcome: 'ok', answer: { questions: ['Who uses it?'], summary: null } };
const GIVES: JobResult = { outcome: 'ok', answer: { questions: [], summary: SUMMARY } };
const HEARD = T0 + (4 * 60 + 20) * 60_000; // 14:20

type Models = { id: string; tier: string }[];
const MODELS: Models = [{ id: 'm-strong', tier: 'strong' }, { id: 'm-small', tier: 'small' }];
type Job = { id: string; machine_id: string; state: string; payload: string };

/** A ready machine (Laptop) and a project that is still being set up (`new`), with no provider yet. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machine = (name: string, state = 'ready') => {
    const id = joinMachine(s.db, name).machine_id;
    s.db.prepare('UPDATE machines SET state=?, engineer_slots=3, test_slots=3 WHERE id=?').run(state, id);
    return id;
  };
  const laptop = machine('Laptop');
  const project = (id: string, key: string) => {
    s.db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)').run(id, key, key, T0);
    s.db.prepare('INSERT INTO loops (project_id) VALUES (?)').run(id);
  };
  project('new', 'RB');
  /** An address provider: every machine can use it. */
  const api = (id: string, at = T0) => {
    s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,'openai-compat',?,?,?,?)")
      .run(id, id, `http://127.0.0.1:1111/${id}`, JSON.stringify(MODELS), at);
    saveProviderKey(s.dir, id, KEY);
  };
  /** A command-line provider that this machine reported as working. */
  const cli = (id: string, on = laptop, models: Models = []) => {
    s.db.prepare("INSERT OR IGNORE INTO providers (id, kind, name, models, created_at) VALUES (?,'claude-code',?,?,?)").run(id, id, JSON.stringify(models), T0);
    s.db.prepare('INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,?,1)').run(on, id);
  };
  const state = (id: string, to: string, lastSeen: number | null = HEARD) => s.db.prepare('UPDATE machines SET state=?, last_seen_at=? WHERE id=?').run(to, lastSeen, id);
  const talk = (o: Partial<StartTalkInput> = {}, projectId = 'new') => {
    c.tick();
    const made = makeStartJob(ctx, new Outbox(), projectId, { idea: IDEA, answered: [], ...o });
    assert.equal(made.ok, true);
    return made.ok ? made.jobId : '';
  };
  const claim = (on = laptop, free = 1) => claimWork(ctx, on, { free_engineer_slots: free, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult, on = laptop) => finishWork(ctx, on, job.id, { result });
  const view = () => startTalk(s.db, 'new');
  const job = (id: string) => ({ ...one<Job>(s.db, 'SELECT id, machine_id, state, payload FROM jobs WHERE id=?', id) });
  return { s, c, ctx, laptop, machine, project, api, cli, state, talk, claim, finish, view, job };
}

const startOf = (job: ClaimedJob) => job.payload as unknown as StartPayload & { round: number };

const AWAY = 'The computer "Laptop" has not answered since 14:20. Your idea is asked as soon as it, or another computer with an AI provider, is ready.';
const FULL = 'All places for work on "Laptop" are taken. Your idea is next when one is free.';
const SOON = 'The computer picks this up within a few seconds.';

test('a round that waits for a machine that is asleep or offline says since when', (t) => {
  for (const state of ['asleep', 'offline']) {
    const w = world(t);
    w.api('pv-api');
    w.talk();
    w.state(w.laptop, state);
    const v = w.view();
    assert.equal(v.state, 'waiting');
    assert.equal(v.wait?.code, 'start_wait_machine', state);
    assert.equal(v.wait?.plain, AWAY, state);
    assert.match(v.wait!.tech, /Laptop since 14:20/);
  }
});

test('a machine that was never heard from is named without a time', (t) => {
  const w = world(t);
  w.api('pv-api');
  w.talk();
  w.state(w.laptop, 'offline', null);
  assert.equal(w.view().wait?.plain, 'The computer "Laptop" has not answered. Your idea is asked as soon as it, or another computer with an AI provider, is ready.');
});

test('a round says when every place for work is taken by a build, a review or another role job', (t) => {
  const w = world(t);
  w.api('pv-api');
  w.talk();
  const lease = (kind: 'build' | 'review' | 'role' | 'checks') => {
    leaseJob(w.s.db, createJob(w.s.db, { kind, projectId: 'new', machineId: w.laptop, payload: {} }, T0 - 1), w.c.now, w.ctx.leaseMs);
  };
  lease('build');
  lease('review');
  lease('checks');
  assert.equal(w.view().wait?.code, 'start_wait_pickup', 'two of three places: a test run takes none');
  lease('role');
  assert.equal(w.view().wait?.code, 'start_wait_slots');
  assert.equal(w.view().wait?.plain, FULL);
  assert.match(w.view().wait!.tech, /slot.*Laptop/);
  w.s.db.prepare('UPDATE machines SET engineer_slots=2 WHERE id=?').run(w.laptop);
  assert.equal(w.view().wait?.code, 'start_wait_slots', 'slots lowered below the work running');
  w.state(w.laptop, 'asleep');
  assert.equal(w.view().wait?.code, 'start_wait_machine', 'a machine that is away comes first');
});

test('a round that only has to be picked up says so, and no other state has a reason to wait', (t) => {
  const w = world(t);
  w.api('pv-api');
  assert.ok(!('wait' in w.view()), 'none');
  w.talk();
  assert.equal(w.view().state, 'waiting');
  assert.equal(w.view().wait?.code, 'start_wait_pickup');
  assert.equal(w.view().wait?.plain, SOON);
  assert.ok(w.view().wait!.tech.trim());
  const first = w.claim()!;
  assert.equal(w.view().state, 'thinking');
  assert.ok(!('wait' in w.view()), 'thinking');
  w.finish(first, ASKS);
  assert.equal(w.view().state, 'questions');
  assert.ok(!('wait' in w.view()), 'questions');
  w.talk({ answered: [PAIR] });
  w.finish(w.claim()!, GIVES);
  assert.equal(w.view().state, 'summary');
  assert.ok(!('wait' in w.view()), 'summary');
  w.talk();
  w.finish(w.claim()!, { outcome: 'error' });
  assert.equal(w.view().state, 'failed');
  assert.ok(!('wait' in w.view()), 'failed');
});

test('a queued round moves to another machine when its own goes away, with that machine\'s provider', (t) => {
  const w = world(t);
  w.cli('pv-cli', w.laptop, [{ id: 'c-small', tier: 'small' }]);
  w.api('pv-api', T0 + 1); // newer, so the laptop's own command-line provider is chosen first
  const desktop = w.machine('Desktop');
  w.talk();
  w.finish(w.claim()!, ASKS);
  const id = w.talk({ answered: [PAIR] });
  const before = JSON.parse(w.job(id).payload) as StartPayload & { round: number };
  assert.equal(before.provider_id, 'pv-cli');
  w.state(w.laptop, 'asleep');

  const seen = w.ctx.seen.length;
  const claimed = w.claim(desktop)!;
  assert.equal(claimed.id, id);
  assert.ok(w.ctx.seen.slice(seen).some((m) => m.topic === 'loops'), 'the open screens are told');
  assert.equal(w.job(id).machine_id, desktop);
  assert.equal(w.job(id).state, 'leased');
  const p = startOf(claimed);
  assert.equal(p.provider_id, 'pv-api');
  assert.deepEqual(p.role, { provider_kind: 'openai-compat', model: 'm-small', tier: 'small', effort: 'low' });
  assert.deepEqual(claimed.connection, { base_url: 'http://127.0.0.1:1111/pv-api', api_key: KEY });
  assert.equal(p.prompt, before.prompt);
  assert.deepEqual(p.talk, before.talk);
  assert.equal(p.round, 2);
  assert.ok(!w.job(id).payload.includes(KEY), 'the key is never stored');
  assert.equal(w.view().state, 'thinking');

  w.finish(claimed, GIVES, desktop);
  assert.equal(w.view().state, 'summary');
  assert.deepEqual(w.view().summary, SUMMARY);
});

test('a machine\'s own round comes first, then the oldest one that may move', (t) => {
  const w = world(t);
  w.api('pv-api');
  const older = w.talk();
  w.project('second', 'SE');
  const newer = w.talk({}, 'second');
  const desktop = w.machine('Desktop');
  w.project('third', 'TH');
  w.s.db.prepare("UPDATE projects SET machine_id=? WHERE id='third'").run(desktop);
  const own = w.talk({}, 'third');
  w.state(w.laptop, 'offline');
  assert.equal(w.claim(desktop)!.id, own);
  assert.equal(w.claim(desktop)!.id, older);
  assert.equal(w.claim(desktop)!.id, newer);
  assert.equal(w.claim(desktop), null);
});

/** The round is where it was queued, as it was. */
function stays(w: ReturnType<typeof world>, before: Job, asking: string, why: string) {
  assert.equal(w.claim(asking), null, why);
  assert.deepEqual(w.job(before.id), before, why);
}

test('a machine with no usable provider, or with no free place, does not get the round', (t) => {
  const w = world(t);
  w.cli('pv-cli'); // works on the laptop only
  const desktop = w.machine('Desktop');
  const id = w.talk();
  w.state(w.laptop, 'asleep');
  stays(w, w.job(id), desktop, 'no provider');
  assert.equal(w.view().state, 'waiting');
  w.cli('pv-cli', desktop);
  assert.equal(w.claim(desktop, 0), null, 'no free place');
  assert.equal(w.job(id).machine_id, w.laptop);
  assert.equal(w.claim(desktop)!.id, id);
});

test('a sample machine does not get the round, the live sample\'s included', (t) => {
  const w = world(t);
  w.api('pv-api');
  const id = w.talk();
  addSampleProjects(w.s.db, T0);
  assert.equal(addLiveSample(w.s.db, w.s.dir, T0), true);
  const samples = readSampleMarker(w.s.db)!.machines;
  assert.ok(samples.some((m) => m.startsWith('sample-')) && samples.some((m) => !m.startsWith('sample-')), 'both kinds of sample machine');
  w.state(w.laptop, 'asleep');
  const before = w.job(id);
  for (const sample of samples) {
    w.s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3 WHERE id=?").run(sample);
    assert.notEqual(w.claim(sample)?.id, id);
    assert.deepEqual(w.job(id), before);
  }
});

test('while its machine is ready or running another machine never gets the round', (t) => {
  for (const state of ['ready', 'running']) {
    const w = world(t);
    w.api('pv-api');
    const desktop = w.machine('Desktop');
    const id = w.talk();
    w.state(w.laptop, state);
    stays(w, w.job(id), desktop, state);
  }
});

test('a machine that comes back before another one asks gets its round as it was', (t) => {
  const w = world(t);
  w.api('pv-api');
  w.machine('Desktop');
  const id = w.talk();
  w.state(w.laptop, 'asleep');
  const before = w.job(id);
  w.state(w.laptop, 'ready');
  assert.equal(w.claim()!.id, id);
  const after = w.job(id);
  assert.equal(after.machine_id, before.machine_id);
  assert.deepEqual(JSON.parse(after.payload), JSON.parse(before.payload));
});

test('a round that is already leased does not move', (t) => {
  const w = world(t);
  w.api('pv-api');
  const desktop = w.machine('Desktop');
  const id = w.talk();
  assert.equal(w.claim()!.id, id);
  w.state(w.laptop, 'asleep');
  stays(w, w.job(id), desktop, 'leased');
  assert.equal(all(w.s.db, 'SELECT 1 FROM jobs').length, 1);
});
