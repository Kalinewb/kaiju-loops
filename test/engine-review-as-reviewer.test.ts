// A review is run as the project's Reviewer (their provider, model, strength and effort), not as the engineer who built it.
// With no working Reviewer it is run as before, as the task's assignee.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload } from '../server/engine/payload.ts';
import type { BuildPayload, ReviewPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, seedProject } from './helpers/engine.ts';

type Stage = 'prototype' | 'development' | 'maintained';
interface Person { id: string; template: string; tier: string; effort?: string; provider?: string | null; model?: string | null; working?: number; sort?: number }

function world(t: test.TestContext, o: { stage?: Stage; risk?: string } = {}) {
  const s = setup(); t.after(s.close);
  seedProject(s.db, joinMachine(s.db).machine_id, { projectStage: o.stage ?? 'development' });
  if (o.risk) s.db.prepare('UPDATE tasks SET risk=?').run(o.risk);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v-cli','claude-code','CLI',?,0)")
    .run(JSON.stringify([{ id: 'cli-standard', tier: 'standard' }, { id: 'cli-strong', tier: 'strong' }]));
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v-api','openai-compat','API',?,0)")
    .run(JSON.stringify([{ id: 'api-standard', tier: 'standard' }, { id: 'api-strong', tier: 'strong' }]));
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, head_sha, base_sha, files_changed) VALUES ('a1','N-1',1,?,'abc','def',?)")
    .run(clock().now, JSON.stringify(['README.md']));
  const person = (p: Person) => s.db.prepare('INSERT INTO people (id, project_id, template, name, provider_id, model_tier, model_id, effort, working, sort) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(p.id, 'p1', p.template, p.id, p.provider === undefined ? 'v-cli' : p.provider, p.tier, p.model ?? null, p.effort ?? 'medium', p.working ?? 1, p.sort ?? 0);
  const engineer = (p: Partial<Person> = {}) => { person({ id: 'eng', template: 'engineer', tier: 'standard', effort: 'low', ...p }); s.db.prepare("UPDATE tasks SET assignee_person_id='eng'").run(); };
  const review = () => buildPayload(s.db, 'review', 'N-1', 'a1') as ReviewPayload;
  const build = () => buildPayload(s.db, 'build', 'N-1', 'a1') as BuildPayload;
  return { db: s.db, person, engineer, review, build };
}

test('the review takes the Reviewer\'s tier and effort, and the build of the same task keeps the engineer\'s', (t) => {
  const w = world(t);
  w.engineer();
  w.person({ id: 'rev', template: 'reviewer', tier: 'strong', effort: 'high' });
  assert.equal(w.review().role.tier, 'strong');
  assert.equal(w.review().role.effort, 'high');
  assert.equal(w.review().role.model, 'cli-strong');
  assert.equal(w.build().role.tier, 'standard');
  assert.equal(w.build().role.effort, 'low');
  assert.equal(w.build().role.model, 'cli-standard');
});

test('the Reviewer\'s provider is used for the review and not for the build', (t) => {
  const w = world(t);
  w.engineer();
  w.person({ id: 'rev', template: 'reviewer', tier: 'standard', provider: 'v-api' });
  assert.equal(w.review().role.provider_kind, 'openai-compat');
  assert.equal(w.review().role.model, 'api-standard');
  assert.equal(w.build().role.provider_kind, 'claude-code');
});

test('the Reviewer\'s own fixed model is used, and the task\'s effort does not override the Reviewer\'s', (t) => {
  const w = world(t);
  w.engineer();
  w.db.prepare("UPDATE tasks SET effort='max'").run();
  w.person({ id: 'rev', template: 'reviewer', tier: 'standard', model: 'my-reviewer-model', effort: 'low' });
  assert.equal(w.review().role.model, 'my-reviewer-model');
  assert.equal(w.review().role.effort, 'low');
  assert.equal(w.build().role.effort, 'max');
});

test('a Reviewer who is not working is ignored: the review is exactly what it is with no Reviewer', (t) => {
  const none = world(t);
  none.engineer();
  const expected = none.review();
  const off = world(t);
  off.engineer();
  off.person({ id: 'rev', template: 'reviewer', tier: 'strong', effort: 'high', provider: 'v-api', working: 0 });
  assert.deepEqual(off.review(), expected);
  assert.equal(expected.role.tier, 'standard');
  assert.equal(expected.role.effort, 'low');
});

test('with two working Reviewers the first by sort is used, and a person of another template is not taken for one', (t) => {
  const w = world(t);
  w.engineer();
  w.person({ id: 'rev-b', template: 'reviewer', tier: 'standard', effort: 'high', provider: 'v-api', sort: 2 });
  w.person({ id: 'rev-a', template: 'reviewer', tier: 'strong', effort: 'max', sort: 1 });
  w.person({ id: 'rev-off', template: 'reviewer', tier: 'small', working: 0, sort: 0 });
  w.person({ id: 'other', template: 'planner', tier: 'small', sort: 0 });
  const { role } = w.review();
  assert.deepEqual(role, { provider_kind: 'claude-code', model: 'cli-strong', tier: 'strong', effort: 'max' });
});

test('a high-risk change on a Maintained project is still reviewed on the strong tier when the Reviewer\'s own tier is standard', (t) => {
  const w = world(t, { stage: 'maintained', risk: 'high' });
  w.engineer();
  // A fixed model of a standard Reviewer is not kept under the forced strong tier; the provider's strong model is used.
  w.person({ id: 'rev', template: 'reviewer', tier: 'standard', effort: 'high', model: 'my-standard-model', provider: 'v-api' });
  assert.deepEqual(w.review().role, { provider_kind: 'openai-compat', model: 'api-strong', tier: 'strong', effort: 'high' });
  assert.equal(w.build().role.tier, 'standard');
});

test('a strong Reviewer keeps their own fixed model under the forced strong tier', (t) => {
  const w = world(t, { stage: 'maintained', risk: 'high' });
  w.engineer();
  w.person({ id: 'rev', template: 'reviewer', tier: 'strong', model: 'my-strong-model' });
  assert.equal(w.review().role.model, 'my-strong-model');
  assert.equal(w.review().role.tier, 'strong');
});
