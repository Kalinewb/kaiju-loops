// The engineer limits of two jobs: a checking loop's look takes a slot of the computer, and an idea of a paused project is
// shaped only while an engineer is free. Driven directly with a fixed clock, like engine-check-loop.test.ts.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';
import type { ClaimedJob, JobPayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };

/**
 * One computer and one finished project with a Build loop and a checking loop 'c1' (running unless said otherwise), which has
 * one person who is due at once. Nothing is ready.
 */
function world(t: TestContext, o: { build?: string; check?: string; slots?: number; engineersMax?: number } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  t.after(s.close);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: o.engineersMax ?? 2 });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.exec("UPDATE projects SET setup_state='ready'");
  s.db.prepare("UPDATE loops SET state=? WHERE id='p1'").run(o.build ?? 'running');
  s.db.prepare("INSERT INTO loops (id, project_id, name, job, state, wakes, engineers_max, started_at, sort) VALUES ('c1','p1','Check','check',?,'daily',2,0,1)").run(o.check ?? 'running');
  s.db.prepare('UPDATE machines SET engineer_slots=?').run(o.slots ?? 20);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  const p = PERSON_TEMPLATES['security-auditor']!;
  s.db.prepare(`INSERT INTO people (id, project_id, loop_id, template, name, job_line, instructions, may, runs, working, provider_id, model_tier, effort)
    VALUES ('who','p1','c1','security-auditor',?,?,?,?,?,1,'v1',?,?)`)
    .run(p.name, p.job_line, p.instructions, p.may, p.runs, p.model_tier, p.effort);
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  /** A task an engineer is building. */
  const building = () => addTask(s.db, 'N-2', 2, { stage: 'building' });
  const built = () => s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-2'").run();
  /** An idea the owner sent, waiting for the product manager. */
  const idea = () => {
    s.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Export the notes',?)").run(c.now);
    addTask(s.db, 'N-3', 3, { stage: 'triage', checks: [] });
    s.db.prepare("UPDATE tasks SET source='idea', source_ref='i1' WHERE id='N-3'").run();
  };
  const jobs = () => all(s.db, 'SELECT id FROM jobs').length;
  return { claim, building, built, idea, jobs };
}

/** What a claimed job is: the person who looks around, the task the product manager shapes, or nothing. */
function given(job: ClaimedJob | null): string | null {
  if (!job) return null;
  const p = job.payload as JobPayload;
  if (p.kind !== 'role') return p.kind;
  return p.role_name === 'look' ? `look by ${p.person_id}` : `${p.role_name} for ${job.payload.task?.id}`;
}

test('a checking loop\'s look waits while the computer\'s one engineer slot is taken', (t) => {
  const w = world(t, { slots: 1 });
  w.building();
  assert.equal(w.claim(), null);
  assert.equal(w.jobs(), 0);
  w.built();
  assert.equal(given(w.claim()), 'look by who', 'due all along: only the slot held it back');
});

test('an open look of a checking loop takes no engineer from shaping an idea while the Build loop is paused', (t) => {
  const w = world(t, { build: 'stopped', engineersMax: 1 });
  assert.equal(given(w.claim()), 'look by who');
  w.idea();
  assert.equal(given(w.claim()), 'pm for N-3');
});

for (const [limit, o] of [['the computer\'s one engineer slot', { slots: 1 }], ['the Build loop\'s one engineer', { engineersMax: 1 }]] as const) {
  test(`an idea of a paused project waits while ${limit} is taken`, (t) => {
    // The checking loop is stopped, so that its look is not what the claim answers with.
    const w = world(t, { build: 'stopped', check: 'stopped', ...o });
    w.building();
    w.idea();
    assert.equal(w.claim(), null);
    assert.equal(w.jobs(), 0);
    w.built();
    assert.equal(given(w.claim()), 'pm for N-3', 'it could be shaped all along: only the limit held it back');
  });
}
