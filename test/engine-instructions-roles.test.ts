// What the owner writes under 'Full instructions' for the product manager and the lead goes with the jobs the server makes for
// them: triage, split and the lead's run. It is sent once, as the payload's `instructions`, and never inside the prompt.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { BuildPayload, ClaimedJob, FinishRequest, JobResult, LeadPayload, RolePayload } from '../shared/runner-api.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { addPeopleOfPreset } from '../server/engine/team.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };
const OWNERS_TEXT = 'Ask me before you plan anything about payments.';
const LEAD_TEXT = 'Put anything a customer can see first.';

const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };

function base() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result } as FinishRequest);
  return { s, c, m, claim, finish };
}

/** A running loop with the people of the "Prototype crew" (a product manager, no lead) and one task, N-1. */
function pmWorld() {
  const w = base();
  w.s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(w.s.db, w.m.machine_id, { maxAttempts: 3, engineersMax: 3, files: ['server/*', 'web/*'] });
  addPeopleOfPreset(w.s.db, 'p1', 'prototype-crew');
  const pm = one<{ id: string; instructions: string }>(w.s.db, "SELECT id, instructions FROM people WHERE project_id='p1' AND template='product-manager'");
  w.c.tick(5000);
  const toTriage = () => w.s.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-1'").run();
  const write = (instructions: string, jobLine?: string) => {
    w.s.db.prepare('UPDATE people SET instructions=? WHERE id=?').run(instructions, pm.id);
    if (jobLine !== undefined) w.s.db.prepare('UPDATE people SET job_line=? WHERE id=?').run(jobLine, pm.id);
  };
  /** Three counted failures in a row, after which the product manager is asked to split the task. */
  const useUpTheTries = () => {
    for (let i = 0; i < 3; i++) {
      const build = must(w.claim());
      assert.equal((build.payload as BuildPayload).task.id, 'N-1');
      w.finish(build, BUILD_OK);
      w.finish(must(w.claim()), CHECKS_FAILED);
    }
  };
  return { ...w, pm, toTriage, write, useUpTheTries };
}

/** A running loop with a working lead person (every 10 minutes), a product manager with their own text, and a held task. */
function leadWorld(instructions: string) {
  const w = base();
  seedProject(w.s.db, w.m.machine_id, { engineersMax: 2 });
  w.s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, instructions, runs, runs_arg, working) VALUES ('lead1','p1','lead','Lead',?,'every_minutes',10,1)")
    .run(instructions);
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, instructions, working) VALUES ('pm1','p1','product-manager','Product manager',?,1)")
    .run(OWNERS_TEXT);
  w.c.tick(5000);
  return w;
}

const roleOf = (job: ClaimedJob | null, name: string): RolePayload => {
  const payload = must(job).payload as RolePayload;
  assert.equal(payload.role_name, name);
  return payload;
};

test("a triage job carries the preset product manager's full instructions, and not inside the prompt", (t) => {
  const w = pmWorld(); t.after(w.s.close);
  assert.ok(w.pm.instructions, 'the preset wrote instructions');
  w.toTriage();
  const payload = roleOf(w.claim(), 'pm');
  assert.equal(payload.instructions, w.pm.instructions);
  assert.ok(!payload.prompt.includes(w.pm.instructions));
});

test("after the owner changes the product manager's text, the next triage job carries the new text", (t) => {
  const w = pmWorld(); t.after(w.s.close);
  w.toTriage();
  const first = must(w.claim());
  w.write(OWNERS_TEXT);
  w.finish(first, { outcome: 'env_failed', detail: 'the machine fell over' });
  w.c.tick(6 * 60_000);
  const payload = roleOf(w.claim(), 'pm');
  assert.equal(payload.instructions, OWNERS_TEXT);
  assert.ok(!payload.prompt.includes(OWNERS_TEXT));
});

test("a split job carries the product manager's text, and not inside the prompt", (t) => {
  const w = pmWorld(); t.after(w.s.close);
  w.write(OWNERS_TEXT);
  w.useUpTheTries();
  const payload = roleOf(w.claim(), 'split');
  assert.equal(payload.instructions, OWNERS_TEXT);
  assert.ok(!payload.prompt.includes(OWNERS_TEXT));
});

test("a lead job carries the lead's own text, not the product manager's, and not inside the prompt", (t) => {
  const w = leadWorld(LEAD_TEXT); t.after(w.s.close);
  const payload = must(w.claim()).payload as unknown as LeadPayload;
  assert.equal(payload.role_name, 'lead');
  assert.equal(payload.instructions, LEAD_TEXT);
  assert.ok(!payload.prompt.includes(LEAD_TEXT));
});

test('a lead with blank instructions and a blank job line gives a payload with no instructions key', (t) => {
  const w = leadWorld('  '); t.after(w.s.close);
  const payload = must(w.claim()).payload as unknown as LeadPayload;
  assert.equal(payload.role_name, 'lead');
  assert.equal('instructions' in payload, false);
});

test('a product manager with blank instructions and a blank job line gives triage and split payloads with no instructions key', (t) => {
  const triage = pmWorld(); t.after(triage.s.close);
  triage.write('  ', '');
  triage.toTriage();
  assert.equal('instructions' in roleOf(triage.claim(), 'pm'), false);

  const split = pmWorld(); t.after(split.s.close);
  split.write('', '  ');
  split.useUpTheTries();
  assert.equal('instructions' in roleOf(split.claim(), 'split'), false);
});

test('a project with no product manager gives a triage payload with no instructions key', (t) => {
  const w = pmWorld(); t.after(w.s.close);
  w.s.db.prepare('DELETE FROM people WHERE id=?').run(w.pm.id);
  w.toTriage();
  const payload = roleOf(w.claim(), 'pm');
  assert.equal(payload.person_id, null);
  assert.equal('instructions' in payload, false);
});
