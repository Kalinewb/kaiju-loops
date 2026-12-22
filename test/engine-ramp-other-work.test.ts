// A loop that has just started adds engineers one at a time (shared/ramp.ts) for triage, split and lead runs too, not only for
// builds: the product manager's and the lead's runs take an engineer, so they wait for the ramp like a build does.
// Driven directly through claimWork with a fixed clock, with the setups of the triage, split and lead claim tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { busyEngineers } from '../server/engine/busy.ts';
import { setPhase } from '../server/engine/apply.ts';
import { RAMP_STEP_MIN } from '../shared/ramp.ts';
import type { RolePayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 3, free_test_slots: 3 };
const MINUTE = 60_000;
type Work = 'triage' | 'split' | 'lead';

/**
 * A running loop (up to 3 engineers) on a machine with 3 slots, started now (or never, with `startedAt: null`), with one build
 * already leased, and then the other work that wants an engineer: a task in triage, a task that used up its tries, or a due lead.
 */
function world(work: Work, o: { startedAt?: 'now' | null } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=3, test_slots=3').run();
  seedProject(s.db, m.machine_id, { engineersMax: 3, files: ['a/**'] });
  s.db.prepare("UPDATE tasks SET title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  c.tick(5000);
  s.db.prepare("UPDATE loops SET goal='steady', started_at=?").run(o.startedAt === null ? null : c.now);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const busy = () => busyEngineers(s.db, 'p1', new Set());
  // The one build: N-1 is ready, and nothing else is there yet to be handed out before it.
  assert.equal(claim()?.payload.kind, 'build');
  assert.equal(busy(), 1);
  c.tick(1000);
  if (work === 'triage') {
    addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the clock', body: 'The bar should show the clock.', checks: [], files: [] });
  } else if (work === 'split') {
    addTask(s.db, 'N-2', 2, { stage: 'held', title: 'Show the clock', body: 'The bar should show the clock.', files: ['b/**'] });
    const task = one<any>(s.db, "SELECT * FROM tasks WHERE id='N-2'");
    setPhase(s.db, task, { phase: 'held', cause: { code: 'split_waiting', params: { n: 3 } } }, c.now);
  } else {
    s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
      .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
    s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, runs, runs_arg, working) VALUES ('lead1','p1','lead','Lead','v1','strong','high','every_minutes',10,1)").run();
  }
  const roleJobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='role'");
  /** Triage runs under the product manager's role name; the split and the lead under their own. */
  const roleName = (job: { payload: unknown }) => (job.payload as RolePayload).role_name;
  const expected = work === 'triage' ? 'pm' : work;
  return { s, c, claim, busy, roleJobs, roleName, expected };
}

for (const work of ['triage', 'split', 'lead'] as const) {
  test(`${work}: in a loop that has just started, with one build running, no ${work} job starts until the ramp allows a second engineer`, (t) => {
    const w = world(work); t.after(w.s.close);
    const started = one<{ started_at: number }>(w.s.db, 'SELECT started_at FROM loops').started_at;
    // (1) The ramp allows 1 engineer and the build is it.
    assert.equal(w.claim(), null, `no ${work} job at the start`);
    w.c.tick(MINUTE);
    assert.equal(w.claim(), null, `still none a minute later`);
    assert.equal(w.roleJobs().length, 0);
    assert.equal(w.busy(), 1);
    // (2) RAMP_STEP_MIN minutes after the start the ramp allows 2.
    w.c.now = started + RAMP_STEP_MIN * MINUTE;
    const job = w.claim();
    assert.ok(job, `the ${work} job starts`);
    assert.equal(job.payload.kind, 'role');
    assert.equal(w.roleName(job), w.expected);
    assert.equal(w.busy(), 2);
    // The ramp allows 2 and two are at work: nothing more starts.
    w.c.tick(1000);
    assert.equal(w.claim(), null);
    assert.equal(w.roleJobs().length, 1);
  });

  test(`${work}: a loop with no stored start time starts its ${work} job beside the build at once`, (t) => {
    const w = world(work, { startedAt: null }); t.after(w.s.close);
    const job = w.claim();
    assert.ok(job, `the ${work} job starts`);
    assert.equal(w.roleName(job), w.expected);
    assert.equal(w.busy(), 2);
  });
}

test('triage, split and the lead all wait together: with all three due and one build running, none starts, and the first to start at the second engineer is the lead', (t) => {
  const w = world('lead'); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { stage: 'triage', title: 'Show the clock', body: 'The bar should show the clock.', checks: [], files: [] });
  addTask(w.s.db, 'N-3', 3, { stage: 'held', title: 'Show the date', body: 'The bar should show the date.', files: ['c/**'] });
  setPhase(w.s.db, one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-3'"), { phase: 'held', cause: { code: 'split_waiting', params: { n: 3 } } }, w.c.now);
  const started = one<{ started_at: number }>(w.s.db, 'SELECT started_at FROM loops').started_at;
  assert.equal(w.claim(), null);
  assert.equal(w.busy(), 1);
  assert.equal(w.roleJobs().length, 0);
  w.c.now = started + RAMP_STEP_MIN * MINUTE;
  assert.equal(w.roleName(w.claim()!), 'lead');
  w.c.tick(1000);
  assert.equal(w.claim(), null, 'the ramp allows 2 and the build and the lead are them');
  assert.equal(w.busy(), 2);
});
