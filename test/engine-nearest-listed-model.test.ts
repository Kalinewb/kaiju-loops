// An API provider that lists no model of a person's strength gives them the nearest listed one, so they can work. A
// command-line provider picks its own model from the strength, so it is sent none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload, modelFor } from '../server/engine/payload.ts';
import { personOfTemplate, pmPerson } from '../server/engine/triage.ts';
import type { BuildPayload, ReviewPayload, Tier } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, seedProject } from './helpers/engine.ts';

const list = (...tiers: Tier[]) => JSON.stringify(tiers.map((tier) => ({ id: `m-${tier}`, tier })));

function world(t: test.TestContext, o: { models: string; kind?: string; tier?: Tier; raised?: boolean; model?: string }) {
  const s = setup(); t.after(s.close);
  seedProject(s.db, joinMachine(s.db).machine_id, { projectStage: o.raised ? 'maintained' : 'development' });
  if (o.raised) s.db.prepare("UPDATE tasks SET risk='high'").run();
  const tier = o.tier ?? 'standard';
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1',?,'P',0)").run(o.kind ?? 'openai-compat');
  // The column refuses damaged text; an older or hand-edited database may still hold it.
  s.db.exec('PRAGMA ignore_check_constraints = ON');
  s.db.prepare("UPDATE providers SET models=? WHERE id='v1'").run(o.models);
  s.db.exec('PRAGMA ignore_check_constraints = OFF');
  const person = (id: string, template: string) => s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, model_id) VALUES (?,'p1',?,?,'v1',?,?)")
    .run(id, template, id, tier, o.model ?? null);
  person('eng', 'engineer');
  s.db.prepare("UPDATE tasks SET assignee_person_id='eng'").run();
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, tier, head_sha, base_sha, files_changed) VALUES ('a1','N-1',1,?,?,'abc','def','[\"README.md\"]')")
    .run(clock().now, tier);
  return {
    db: s.db, person,
    build: () => (buildPayload(s.db, 'build', 'N-1', 'a1') as BuildPayload).role,
    review: () => (buildPayload(s.db, 'review', 'N-1', 'a1') as ReviewPayload).role,
  };
}

test('a small and a strong person both get the only listed model for a build, and keep their strength', (t) => {
  for (const tier of ['small', 'strong'] as const) {
    const role = world(t, { models: list('standard'), tier }).build();
    assert.equal(role.model, 'm-standard', tier);
    assert.equal(role.tier, tier);
  }
});

test('the exact strength comes first, then the stronger neighbour, then the weaker one', () => {
  assert.equal(modelFor('openai-compat', list('small', 'standard', 'strong'), 'standard'), 'm-standard');
  assert.equal(modelFor('openai-compat', list('small', 'strong'), 'standard'), 'm-strong');
  assert.equal(modelFor('openai-compat', list('strong', 'standard'), 'small'), 'm-standard');
  assert.equal(modelFor('openai-compat', list('small', 'standard'), 'strong'), 'm-standard');
  assert.equal(modelFor('openai-compat', list('small'), 'strong'), 'm-small');
});

test('the project\'s Reviewer gets the nearest listed model for a review', (t) => {
  const w = world(t, { models: list('small', 'strong') });
  w.person('rev', 'reviewer');
  assert.equal(w.review().model, 'm-strong');
  assert.equal(w.review().tier, 'standard');
});

test('a review run as the assignee gets the nearest listed model too', (t) => {
  assert.equal(world(t, { models: list('standard'), tier: 'small' }).review().model, 'm-standard');
});

test('a raised review with no strong model gets the strongest listed, not a weaker fixed model', (t) => {
  for (const reviewer of [true, false]) {
    const w = world(t, { models: list('small', 'standard'), raised: true, model: 'my-model' });
    if (reviewer) w.person('rev', 'reviewer');
    const role = w.review();
    assert.equal(role.model, 'm-standard');
    assert.equal(role.tier, 'strong');
  }
});

test('the product manager and the lead get the nearest listed model', (t) => {
  const w = world(t, { models: list('standard'), tier: 'strong' });
  w.person('pm', 'product-manager');
  w.person('lead', 'lead');
  for (const { role } of [pmPerson(w.db, 'p1'), personOfTemplate(w.db, 'p1', 'lead')]) {
    assert.equal(role.model, 'm-standard');
    assert.equal(role.tier, 'strong');
  }
});

test('an empty or damaged list gives no model and does not throw', (t) => {
  for (const models of ['[]', 'not json', '{}', '[null,5,{"tier":"standard"}]']) {
    const w = world(t, { models });
    w.person('rev', 'reviewer');
    w.person('pm', 'product-manager');
    w.person('lead', 'lead');
    for (const role of [w.build(), w.review(), pmPerson(w.db, 'p1').role, personOfTemplate(w.db, 'p1', 'lead').role]) assert.equal(role.model, null, models);
  }
});

test('a command-line provider with no model of the strength is still sent none', (t) => {
  const w = world(t, { models: list('standard'), kind: 'claude-code', tier: 'strong' });
  w.person('pm', 'product-manager');
  w.person('lead', 'lead');
  for (const role of [w.build(), w.review(), pmPerson(w.db, 'p1').role, personOfTemplate(w.db, 'p1', 'lead').role]) assert.equal(role.model, null);
  w.person('rev', 'reviewer');
  assert.equal(w.review().model, null);
});
