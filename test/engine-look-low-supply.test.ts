// A checking loop that wakes when something runs low ('ideas_low', 'queue_low') must not keep looking for nothing: what
// its people find has to be able to fill what it waits for, or it looks at most once a day. Driven with a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';
import type { JobPayload } from '../shared/runner-api.ts';
import { all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const finding = (title: string) => ({ title, description: 'The bar is cut off.', where: 'web/src/bar.tsx', severity: 'high' });

/** A running Build loop with nothing ready, and a running checking loop with this rule and one person who may `may`. */
function world(t: { after: (fn: () => void) => void }, wakes: 'ideas_low' | 'queue_low', may: 'read' | 'tasks') {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare('UPDATE machines SET engineer_slots=20').run();
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO loops (id, project_id, name, job, state, wakes, engineers_max, started_at, sort) VALUES ('c1','p1','Check','check','running',?,0,?,1)")
    .run(wakes, c.now);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'B' }]), c.now);
  const p = PERSON_TEMPLATES['security-auditor']!;
  s.db.prepare(`INSERT INTO people (id, project_id, loop_id, template, name, job_line, instructions, may, runs, working, provider_id, model_tier, effort)
    VALUES ('who','p1','c1','security-auditor',?,?,?,?,'on_ask',1,'v1','strong',?)`)
    .run(p.name, p.job_line, p.instructions, may, p.effort);
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  /** Claims the person's look, which must be there, and ends it with these finds. Returns when the look was made. */
  const look = (...titles: string[]) => {
    const made = c.now;
    const job = claim();
    const payload = job?.payload as JobPayload | undefined;
    assert.ok(payload?.kind === 'role' && payload.role_name === 'look', 'a look is due');
    c.tick(1);
    finishWork(ctx, m.machine_id, job!.id, { result: { outcome: 'ok', answer: { findings_found: titles.map(finding) } } });
    return made;
  };
  const count = (table: 'ideas' | 'tasks', where: string) => all<{ id: string }>(s.db, `SELECT id FROM ${table} WHERE ${where}`).length;
  const ideas = () => count('ideas', "state='new'");
  const filed = () => count('tasks', "stage='triage'");
  return { s, c, claim, look, ideas, filed };
}

for (const may of ['tasks', 'read'] as const) {
  test(`ideas_low: what a person who may ${may === 'read' ? 'only read' : 'open tasks'} finds becomes ideas, and enough of them end the looking`, (t) => {
    const w = world(t, 'ideas_low', may);
    w.look('One', 'Two', 'Three');
    assert.deepEqual([w.ideas(), w.filed()], [3, 0]);
    for (const wait of [10 * MINUTE, DAY]) {
      w.c.tick(wait);
      assert.equal(w.claim(), null);
    }
  });
}

test('ideas_low: while ideas are still low after a find, it looks again after 10 minutes', (t) => {
  const w = world(t, 'ideas_low', 'tasks');
  const looked = w.look('One');
  w.c.now = looked + 10 * MINUTE - 1;
  assert.equal(w.claim(), null);
  w.c.tick(1);
  w.look('Two');
  assert.equal(w.ideas(), 2);
});

test('queue_low: a person who may only read cannot fill the queue, so looks at most once a day', (t) => {
  const w = world(t, 'queue_low', 'read');
  const looked = w.look('One');
  assert.deepEqual([w.ideas(), w.filed()], [1, 0]);
  w.c.tick(10 * MINUTE);
  assert.equal(w.claim(), null);
  w.c.now = looked + DAY - 1;
  assert.equal(w.claim(), null);
  w.c.tick(1);
  w.look('Two');
});

test('queue_low: a merge does not bring back a person who may only read before a day has passed', (t) => {
  const w = world(t, 'queue_low', 'read');
  w.look();
  w.c.tick(10 * MINUTE);
  w.s.db.prepare("UPDATE tasks SET stage='merged', merged_at=? WHERE id='N-1'").run(w.c.now);
  w.c.tick(10 * MINUTE);
  assert.equal(w.claim(), null);
  w.c.tick(DAY);
  w.look();
});

test('queue_low: a person who files tasks still looks again after 10 minutes', (t) => {
  const w = world(t, 'queue_low', 'tasks');
  w.look('One');
  assert.deepEqual([w.ideas(), w.filed()], [0, 1]);
  w.c.tick(10 * MINUTE);
  // The task that was filed is sorted first, then the look is made.
  const sorting = w.claim()?.payload as JobPayload | undefined;
  assert.ok(sorting?.kind === 'role' && sorting.role_name === 'pm');
  w.look('Two');
});
