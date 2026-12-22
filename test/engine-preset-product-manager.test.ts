// The built-in teams make their product manager from the template 'product-manager' (shared/presets.ts). The engine must use
// that person: triage runs with their provider, strength and effort, and a task that used up its tries is split by them.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { BuildPayload, ClaimedJob, FinishRequest, JobResult, RolePayload } from '../shared/runner-api.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { addPeopleOfPreset } from '../server/engine/team.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };
const ROLE = { provider_kind: 'claude-code', model: 'model-strong', tier: 'strong', effort: 'high' };

/** A running loop with the people of the "Prototype crew" (no lead) and one task, N-1. Its product manager has a provider. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { maxAttempts: 3, engineersMax: 3, files: ['server/*', 'web/*'] });
  addPeopleOfPreset(s.db, 'p1', 'prototype-crew');
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
  s.db.prepare("UPDATE people SET provider_id='v1', model_tier='strong', effort='high' WHERE project_id='p1' AND template='product-manager'").run();
  const pm = one<{ id: string }>(s.db, "SELECT id FROM people WHERE project_id='p1' AND template='product-manager'").id;
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result } as FinishRequest);
  const toTriage = () => s.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-1'").run();
  return { s, pm, claim, finish, toTriage };
}
type W = ReturnType<typeof world>;
const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };

/** Three counted failures in a row: a build that makes a change, and checks that fail. */
function useUpTheTries(w: W) {
  for (let i = 0; i < 3; i++) {
    const build = must(w.claim());
    assert.equal((build.payload as BuildPayload).task.id, 'N-1');
    w.finish(build, BUILD_OK);
    w.finish(must(w.claim()), CHECKS_FAILED);
  }
}

test('a task in triage goes to the preset product manager, with their provider, strength and effort', (t) => {
  const w = world(); t.after(w.s.close);
  w.toTriage();
  const payload = must(w.claim()).payload as RolePayload;
  assert.equal(payload.role_name, 'pm');
  assert.equal(payload.person_id, w.pm);
  assert.deepEqual(payload.role, ROLE);
});

test('a task that used up its tries is split by the preset product manager, and the owner is not asked', (t) => {
  const w = world(); t.after(w.s.close);
  useUpTheTries(w);
  const payload = must(w.claim()).payload as RolePayload;
  assert.equal(payload.role_name, 'split');
  assert.equal(payload.person_id, w.pm);
  assert.deepEqual(payload.role, ROLE);
  assert.equal(all(w.s.db, 'SELECT 1 FROM questions').length, 0);
});

test('a resting product manager splits nothing: the owner is asked', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare('UPDATE people SET working=0 WHERE id=?').run(w.pm);
  useUpTheTries(w);
  assert.equal(w.claim(), null);
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='role'").length, 0);
  const questions = all<{ body_code: string; state: string }>(w.s.db, 'SELECT body_code, state FROM questions');
  assert.deepEqual(questions.map((q) => [q.body_code, q.state]), [['question_attempts_cap', 'open']]);
});

test("a product manager with the older template 'pm' still gets the triage job", (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE people SET template='pm' WHERE id=?").run(w.pm);
  w.toTriage();
  const payload = must(w.claim()).payload as RolePayload;
  assert.equal(payload.role_name, 'pm');
  assert.equal(payload.person_id, w.pm);
  assert.deepEqual(payload.role, ROLE);
});
