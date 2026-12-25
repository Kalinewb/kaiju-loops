// A rule under "Who gets what" can name a second person ("an engineer, then a database reviewer"). That person checks the
// built change in place of the usual Reviewer, also on a prototype. The keys are fake ones, in a temporary data folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { buildPayload } from '../server/engine/payload.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { ClaimedJob, ReviewPayload } from '../shared/runner-api.ts';
import { T0, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const AT = { eng: 'http://127.0.0.1:1111/v1', rev: 'http://127.0.0.1:2222/v1', spec: 'http://127.0.0.1:3333/v1' };
const key = (who: keyof typeof AT) => `sk-test-${who}-0123456789-not-a-real-key`;
const DATABASE = ['db/migrations/1.sql'];

interface Options { stage?: 'prototype' | 'development' | 'maintained'; planned?: string[]; risk?: string }
interface Person { template?: string; tier?: string; effort?: string; may?: string; working?: number; loop?: string; instructions?: string; sort?: number }

/** One task, an engineer and a Reviewer, and a specialist whom a rule may name second. Each has a provider of their own. */
function world(t: test.TestContext, o: Options = {}) {
  const s = setup(); t.after(s.close);
  const c = clock();
  const ctx = makeCtx(s.db, c, s.dir);
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId, { projectStage: o.stage ?? 'development', checks: [{ cmd: 'true', expect: 'exit0' }], files: o.planned });
  if (o.risk) s.db.prepare('UPDATE tasks SET risk=?').run(o.risk);
  s.db.prepare('INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES (?,?,?,?,1)').run('area', 'p1', 'database changes', JSON.stringify(['**/migrations/**']));
  Object.entries(AT).forEach(([who, url], i) => s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)')
    .run(`pv-${who}`, 'openai-compat', who, url, JSON.stringify([{ id: `${who}-standard`, tier: 'standard' }, { id: `${who}-strong`, tier: 'strong' }]), T0 + i));
  writeFileSync(join(s.dir, 'secrets.json'), JSON.stringify({ providers: Object.fromEntries((Object.keys(AT) as (keyof typeof AT)[]).map((w) => [`pv-${w}`, { api_key: key(w) }])) }), { mode: 0o600 });

  const person = (id: 'eng' | 'rev' | 'spec' | string, p: Person = {}) => s.db.prepare(`INSERT INTO people (id, project_id, template, name, instructions, may, provider_id, model_tier, effort, working, loop_id, sort)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'p1', p.template ?? 'engineer', id, p.instructions ?? '', p.may ?? 'read', Object.hasOwn(AT, id) ? `pv-${id}` : 'pv-spec',
    p.tier ?? 'standard', p.effort ?? 'medium', p.working ?? 1, p.loop ?? null, p.sort ?? 0);
  person('eng', { may: 'code' });
  person('rev', { template: 'reviewer', instructions: 'Read it all.' });
  const specialist = (p: Person = {}) => person('spec', { template: 'database-reviewer', tier: 'strong', effort: 'high', instructions: 'Check that no data is lost.', ...p });

  const rule = (id: string, then: string | null, p: { match?: object; person?: string; sort?: number } = {}) =>
    s.db.prepare('INSERT INTO assign_rules (id, project_id, sort, match, person_id, then_person_id) VALUES (?,?,?,?,?,?)')
      .run(id, 'p1', p.sort ?? 1, JSON.stringify(p.match ?? {}), p.person ?? 'eng', then);

  const claim = () => claimWork(ctx, machineId, SLOTS)!;
  const finish = (job: ClaimedJob, result: object) => finishWork(ctx, machineId, job.id, { result: result as never });
  /** Builds the task and passes its tests. */
  const tested = (changed: string[] = ['built.txt']) => {
    finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: changed });
    finish(claim(), { outcome: 'passed' });
  };
  const stage = () => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks').stage;
  const attempt = () => one<{ id: string }>(s.db, 'SELECT id FROM attempts').id;
  /** The review as it would be written now. */
  const review = () => buildPayload(s.db, 'review', 'N-1', attempt()) as ReviewPayload;
  const store = (job: ClaimedJob, events: unknown[]) => storeEvents(ctx, machineId, job.id, events);
  return { db: s.db, c, person, specialist, rule, claim, finish, tested, stage, review, store };
}

const reviewJob = (job: ClaimedJob) => job.payload as ReviewPayload;

test('the review runs as the rule\'s second person, with their provider, model, strength, effort and instructions', (t) => {
  const w = world(t);
  w.specialist();
  w.rule('r1', 'spec');
  w.tested();
  const job = w.claim();
  assert.equal(job.payload.kind, 'review');
  assert.equal(reviewJob(job).person_id, 'spec');
  assert.deepEqual(reviewJob(job).role, { provider_kind: 'openai-compat', model: 'spec-strong', tier: 'strong', effort: 'high' });
  assert.equal(reviewJob(job).instructions, 'Check that no data is lost.');
  assert.deepEqual(job.connection, { base_url: AT.spec, api_key: key('spec') });
});

test('the risk rules raise the strength of a second person too', (t) => {
  const w = world(t, { stage: 'maintained', risk: 'high' });
  w.specialist({ tier: 'standard' });
  w.rule('r1', 'spec');
  w.tested();
  assert.equal(w.review().role.tier, 'strong');
  assert.equal(w.review().role.model, 'spec-strong');
});

test('a second person who may change code checks without the instructions written for that work', (t) => {
  const w = world(t);
  w.specialist({ may: 'code' });
  w.rule('r1', 'spec');
  w.tested();
  assert.equal(w.review().person_id, 'spec');
  assert.equal('instructions' in w.review(), false);
});

test('an area is judged by the files the change really touched, not by the planned ones', (t) => {
  const match = { area: 'database changes' };
  const touched = world(t, { planned: ['src/app.ts'] });
  touched.specialist();
  touched.rule('r1', 'spec', { match });
  touched.tested(DATABASE);
  assert.equal(touched.review().person_id, 'spec');

  const onlyPlanned = world(t, { planned: DATABASE });
  onlyPlanned.specialist();
  onlyPlanned.rule('r1', 'spec', { match });
  onlyPlanned.tested(['src/app.ts']);
  assert.equal(onlyPlanned.review().person_id, 'rev');
});

test('a resting second person, or one who is the builder, leaves the change to the Reviewer', (t) => {
  const resting = world(t);
  resting.specialist({ working: 0 });
  resting.rule('r1', 'spec');
  resting.tested();
  assert.equal(resting.review().person_id, 'rev');
  assert.equal(resting.review().instructions, 'Read it all.');

  const same = world(t);
  same.rule('r1', 'eng');
  same.tested();
  assert.equal(same.review().person_id, 'rev');
});

test('with no stored rules the default ones apply by template, and a missing second person leaves it to the Reviewer', (t) => {
  const database = (w: ReturnType<typeof world>) => w.db.prepare("UPDATE sensitive_areas SET name='database'").run();
  const missing = world(t);
  database(missing);
  missing.tested(DATABASE);
  assert.equal(missing.review().person_id, 'rev');

  const found = world(t);
  database(found);
  found.specialist();
  found.tested(DATABASE);
  assert.equal(found.review().person_id, 'spec');
});

test('with no stored rules, a builder of the named template is passed over for the next one', (t) => {
  const w = world(t);
  w.db.prepare("UPDATE sensitive_areas SET name='database'").run();
  w.person('other', { template: 'database-reviewer', sort: 2 });
  w.db.prepare("UPDATE people SET template='database-reviewer' WHERE id='eng'").run();
  w.db.prepare("UPDATE tasks SET assignee_person_id='eng', assign_mode='manual'").run();
  w.tested(DATABASE);
  assert.equal(w.review().person_id, 'other');
});

test('a rule without a second person changes nothing, and a later rule is not asked for one', (t) => {
  const none = world(t);
  none.specialist();
  none.tested();
  const usual = none.review();

  const w = world(t);
  w.specialist();
  w.rule('r1', null);
  w.rule('r2', 'spec', { sort: 2 });
  w.tested();
  const { role, person_id, instructions } = w.review();
  assert.deepEqual({ role, person_id, instructions }, { role: usual.role, person_id: 'rev', instructions: 'Read it all.' });
});

test('a task the owner gave to somebody by hand is checked by the second person too', (t) => {
  const w = world(t);
  w.specialist();
  w.rule('r1', 'spec');
  w.db.prepare("UPDATE tasks SET assignee_person_id='eng', assign_mode='manual'").run();
  w.tested();
  assert.equal(w.review().person_id, 'spec');
});

test('the second person may work in another loop, and the rules are those of the loop that built the change', (t) => {
  const w = world(t);
  w.db.prepare("INSERT INTO loops (id, project_id, state, job) VALUES ('look','p1','running','check')").run();
  w.specialist({ loop: 'look' });
  w.person('away', { loop: 'look', may: 'code' });
  // The first rule is for a person of the other loop, so the loop that built the change passes it over.
  w.rule('r1', 'rev', { person: 'away' });
  w.rule('r2', 'spec', { sort: 2 });
  w.tested();
  assert.equal(w.review().person_id, 'spec');
});

test('on a prototype the change is reviewed when a rule names a second person, and the story says it was', (t) => {
  const w = world(t, { stage: 'prototype' });
  w.specialist();
  w.rule('r1', 'spec');
  w.tested();
  assert.equal(w.stage(), 'review');
  const job = w.claim();
  assert.equal(reviewJob(job).person_id, 'spec');
  w.finish(job, { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'Safe.' } });
  w.finish(w.claim(), { outcome: 'merged', sha: 'fff9999' });
  assert.equal(w.stage(), 'merged');
  assert.match(one<{ text_plain: string }>(w.db, "SELECT text_plain FROM events WHERE kind='merged'").text_plain, /passed its tests and the review/);
});

test('on a prototype a change with no second person to check it is not reviewed', (t) => {
  for (const arrange of [
    () => {},
    (w: ReturnType<typeof world>) => { w.rule('r1', null); },
    (w: ReturnType<typeof world>) => { w.specialist({ working: 0 }); w.rule('r1', 'spec'); },
    (w: ReturnType<typeof world>) => { w.rule('r1', 'eng'); },
  ]) {
    const w = world(t, { stage: 'prototype' });
    arrange(w);
    w.tested();
    assert.equal(w.stage(), 'merging');
    assert.deepEqual(all(w.db, "SELECT 1 FROM jobs WHERE kind='review'"), []);
  }
});

test('a queued review follows a change of the rule', (t) => {
  const w = world(t);
  w.specialist();
  w.rule('r1', null);
  w.tested();
  const queued = () => JSON.parse(one<{ payload: string }>(w.db, "SELECT payload FROM jobs WHERE kind='review'").payload) as ReviewPayload;
  assert.equal(queued().person_id, 'rev');
  w.db.prepare("UPDATE assign_rules SET then_person_id='spec'").run();
  const job = w.claim();
  assert.equal(reviewJob(job).person_id, 'spec');
  assert.equal(reviewJob(job).instructions, 'Check that no data is lost.');
  assert.deepEqual(job.connection, { base_url: AT.spec, api_key: key('spec') });
  assert.equal(queued().person_id, 'spec');
});

test('what the review costs is kept under the second person and their provider', (t) => {
  const w = world(t);
  w.specialist();
  w.rule('r1', 'spec');
  w.tested();
  w.store(w.claim(), [{ id: '00000000-0000-4000-8000-000000000001', kind: 'model_run', data: {
    role: 'review', provider_kind: 'openai-compat', model_id: 'spec-strong', effort: 'high', started_at: 1000, ended_at: 2000, cost_usd: 0.5, cost_estimated: false,
    tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok',
  } }]);
  assert.deepEqual(all(w.db, 'SELECT person_id, provider_id, cost_usd FROM model_runs').map((r) => ({ ...r })), [{ person_id: 'spec', provider_id: 'pv-spec', cost_usd: 0.5 }]);
});
