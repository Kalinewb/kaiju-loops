// A checking loop that waits for little left to build, with a person whose finds become tasks: what they filed and nobody has
// sorted yet is supply too, and a look whose finds were all put off, dropped or taken back made nothing. Driven with a fixed
// clock. The Build loop is paused, so nothing is sorted or built unless a test says so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { undo } from '../server/changes.ts';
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

/** A paused Build loop with nothing ready, and a running checking loop on 'queue_low' with one person who may open tasks. */
function world(t: { after: (fn: () => void) => void }) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare('UPDATE machines SET engineer_slots=20').run();
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE loops SET state='stopped' WHERE job='build'").run();
  s.db.prepare("INSERT INTO loops (id, project_id, name, job, state, wakes, engineers_max, started_at, sort) VALUES ('c1','p1','Check','check','running','queue_low',0,?,1)")
    .run(c.now);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'B' }]), c.now);
  const p = PERSON_TEMPLATES['security-auditor']!;
  s.db.prepare(`INSERT INTO people (id, project_id, loop_id, template, name, job_line, instructions, may, runs, working, provider_id, model_tier, effort)
    VALUES ('who','p1','c1','security-auditor',?,?,?,'tasks','on_ask',1,'v1','strong',?)`)
    .run(p.name, p.job_line, p.instructions, p.effort);
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  /** Claims the person's look, which must be there, and ends it with these finds. Returns when it was made and its tasks. */
  const look = (...titles: string[]) => {
    const made = c.now;
    const job = claim();
    const payload = job?.payload as JobPayload | undefined;
    assert.ok(payload?.kind === 'role' && payload.role_name === 'look', 'a look is due');
    c.tick(1);
    const before = new Set(ids());
    finishWork(ctx, m.machine_id, job!.id, { result: { outcome: 'ok', answer: { findings_found: titles.map(finding) } } });
    return { made, filed: ids().filter((id) => !before.has(id)) };
  };
  const ids = () => all<{ id: string }>(s.db, 'SELECT id FROM tasks ORDER BY seq').map((r) => r.id);
  /** Sorts tasks as the product manager would: 'held' is later, 'dropped' is never. */
  const sort = (stage: 'ready' | 'held' | 'dropped', ...sorted: string[]) => {
    for (const id of sorted) s.db.prepare('UPDATE tasks SET stage=? WHERE id=?').run(stage, id);
  };
  /** Adds a task of its own, not from a look. */
  const task = (id: string, seq: number, stage: 'ready' | 'triage', project = 'p1') =>
    s.db.prepare(`INSERT INTO tasks (id, project_id, seq, title, body, stage, checks, stage_since, created_at, updated_at) VALUES (?,?,?,?,'',?,?,?,?,?)`)
      .run(id, project, seq, id, stage, JSON.stringify([{ cmd: 'npm test', expect: 'exit0' }]), c.now, c.now, c.now);
  /** No look is handed out 10 minutes after `made`. */
  const quietAfter10Minutes = (made: number) => {
    c.now = made + 10 * MINUTE;
    assert.equal(claim(), null);
  };
  return { s, c, claim, look, sort, task, quietAfter10Minutes };
}

test('3 finds that wait to be sorted are enough: no look after 10 minutes nor after a day', (t) => {
  const w = world(t);
  const { made, filed } = w.look('One', 'Two', 'Three');
  assert.equal(filed.length, 3);
  w.quietAfter10Minutes(made);
  w.c.tick(DAY);
  assert.equal(w.claim(), null);
});

test('1 ready and 1 unsorted task are still too few, so a look is due after 10 minutes', (t) => {
  const w = world(t);
  w.task('N-10', 10, 'ready');
  const { made } = w.look('One');
  w.c.now = made + 10 * MINUTE - 1;
  assert.equal(w.claim(), null);
  w.c.tick(1);
  w.look();
});

test('1 ready and 2 unsorted tasks are enough', (t) => {
  const w = world(t);
  w.task('N-10', 10, 'ready');
  const { made } = w.look('One', 'Two');
  w.quietAfter10Minutes(made);
});

test('unsorted tasks of another project do not count', (t) => {
  const w = world(t);
  w.s.db.prepare("INSERT INTO projects (id, key, name, repo_url, main_branch, created_at) VALUES ('p2','O','Other','https://example.test/o.git','main',?)").run(w.c.now);
  for (const n of [1, 2, 3]) w.task(`O-${n}`, n, 'triage', 'p2');
  const { made } = w.look('One');
  w.c.now = made + 10 * MINUTE;
  w.look();
});

const gone = {
  'dropped': (w: ReturnType<typeof world>, filed: string[]) => w.sort('dropped', ...filed),
  'put off': (w: ReturnType<typeof world>, filed: string[]) => w.sort('held', ...filed),
  'taken back with Undo': (w: ReturnType<typeof world>) => {
    for (const { id } of all<{ id: string }>(w.s.db, "SELECT id FROM changes WHERE table_name='found_task'")) undo(w.s.db, id);
    assert.equal(all(w.s.db, "SELECT 1 FROM tasks WHERE stage='triage'").length, 0);
  },
};

for (const [how, take] of Object.entries(gone)) {
  test(`all finds ${how}: no look after 10 minutes, one after a day`, (t) => {
    const w = world(t);
    const { made, filed } = w.look('One', 'Two');
    take(w, filed);
    w.quietAfter10Minutes(made);
    w.c.now = made + DAY - 1;
    assert.equal(w.claim(), null);
    w.c.tick(1);
    w.look();
  });

  test(`all finds ${how}: a look comes earlier once something was merged`, (t) => {
    const w = world(t);
    const { made, filed } = w.look('One', 'Two');
    take(w, filed);
    w.quietAfter10Minutes(made);
    w.s.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, checks=? WHERE id='N-1'").run(w.c.now, JSON.stringify([{ cmd: 'npm test', expect: 'exit0' }]));
    w.look();
  });
}

test('one find became ready and the others were dropped: the next look comes after 10 minutes', (t) => {
  const w = world(t);
  const { made, filed } = w.look('One', 'Two', 'Three');
  w.s.db.prepare('UPDATE tasks SET checks=? WHERE id=?').run(JSON.stringify([{ cmd: 'npm test', expect: 'exit0' }]), filed[0]!);
  w.sort('ready', filed[0]!);
  w.sort('dropped', ...filed.slice(1));
  w.c.now = made + 10 * MINUTE;
  w.look();
});

test('a task that got the number of a find taken back is not that find', (t) => {
  const w = world(t);
  const { made, filed } = w.look('One');
  gone['taken back with Undo'](w);
  w.c.tick(1);
  w.task(filed[0]!, 2, 'ready');
  w.quietAfter10Minutes(made);
});

for (const data of ['{}', '[]', '"x"', 'null', '{"ids":5}', '{"ids":"N-2"}', '{"ids":[]}', '{"ids":[1,2]}', '{"ids":{"a":"N-2"}}']) {
  test(`an event row that holds ${data} changes nothing and throws nothing`, (t) => {
    const w = world(t);
    const { made, filed } = w.look('One', 'Two');
    w.sort('dropped', ...filed);
    assert.equal(w.s.db.prepare("UPDATE events SET data=? WHERE text_code='findings_tasks'").run(data).changes, 1);
    w.c.now = made + 10 * MINUTE;
    w.look();
  });
}
