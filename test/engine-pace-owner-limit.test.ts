// The owner's weekly limit and the pace (server/engine/claim.ts): the weekly line of 'steady' and Make the week last ends
// at that limit, so work is spread up to it. At or over the limit the wait names the limit, not the pace.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork, paceHold } from '../server/engine/claim.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
// T0 is Sunday 10:00. The provider's week runs from 3.5 days before to 3.5 days after it, so half of it has passed.
const STARTS = T0 - 3.5 * DAY;
const RESETS = T0 + 3.5 * DAY; // Wednesday 22:00
/** When a weekly line that ends at `end` percent reaches `used` percent. */
const reaches = (used: number, end: number) => Math.ceil(STARTS + (used / end) * WEEK);

/** A running loop with one ready task, N-1, of an engineer on provider 'va'. 'vb' has an engineer with no task yet. */
function world(t: TestContext, o: { goal?: string; share?: number; reserve?: number } = {}) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const ctx = makeCtx(s.db, c, s.dir);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5, test_slots=5').run();
  seedProject(s.db, machine, { engineersMax: 5, files: ['one'] });
  s.db.prepare('UPDATE loops SET goal=?, week_share=?').run(o.goal ?? 'week', o.share ?? 100);
  const reserve = (pct: number) => {
    s.db.prepare("DELETE FROM loops WHERE id='m'").run();
    s.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state, engineers_max, goal, reserve_pct) VALUES ('m','p1','Look after','maintain',1,'running',5,'full',?)").run(pct);
  };
  if (o.reserve) reserve(o.reserve);
  for (const [person, v, kind] of [['ea', 'va', 'claude-code'], ['eb', 'vb', 'openai-compat']] as const) {
    s.db.prepare('INSERT INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(v, kind, v, T0);
    s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, working) VALUES (?,'p1','engineer',?,?,1)").run(person, person, v);
  }
  const give = (task: string, person: string) => s.db.prepare("UPDATE tasks SET assignee_person_id=?, assign_mode='manual' WHERE id=?").run(person, task);
  give('N-1', 'ea');
  const limits = (value?: unknown) => {
    s.db.prepare("DELETE FROM settings WHERE key='usage_limits'").run();
    if (value !== undefined) s.db.prepare("INSERT INTO settings (key, value) VALUES ('usage_limits', ?)").run(JSON.stringify(value));
  };
  /** The figure a provider reports, in place of any earlier one. */
  const sample = (used: number, id = 'va', window = 'week', resets = RESETS) => {
    s.db.prepare('DELETE FROM limit_samples WHERE provider_id=? AND "window"=?').run(id, window);
    s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run(id, window, used, resets, T0);
  };
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 })?.payload.task.id;
  const hold = (work: { id: string | null; kind: string | null } = { id: 'va', kind: 'claude-code' }) => paceHold(ctx, 'p1', work);
  const wait = (id = 'N-1') => one<{ cause_code: string; cause_tech: string; cause_plain: string }>(s.db, 'SELECT cause_code, cause_tech, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  return { ...s, c, give, reserve, limits, sample, claim, hold, wait };
}
type World = ReturnType<typeof world>;
const codeOf = (w: World, work?: { id: string | null; kind: string | null }) => w.hold(work)?.phase.cause?.code;

test("Make the week last: the line ends at the owner's weekly limit", (t) => {
  for (const used of [29, 30]) {
    const w = world(t);
    w.limits({ week_pct: 60 }); w.sample(used);
    assert.equal(w.claim(), 'N-1', `${used}%`);
  }
  const w = world(t);
  w.limits({ week_pct: 60 }); w.sample(31);
  assert.equal(w.claim(), undefined);
  assert.equal(w.wait().cause_code, 'waiting_pace');
  assert.match(w.wait().cause_plain, /31% of the weekly limit is used, and this loop may use 30% by now, so the next task starts at 12:48\.$/);
  assert.equal(w.hold()!.until, reaches(31, 60));
  w.c.now = reaches(31, 60) - 1;
  assert.equal(w.claim(), undefined);
  w.c.now = reaches(31, 60);
  assert.equal(w.claim(), 'N-1');
});

test("a steady loop's share is taken of the owner's weekly limit", (t) => {
  const under = world(t, { goal: 'steady', share: 50 });
  under.limits({ week_pct: 60 }); under.sample(15);
  assert.equal(under.claim(), 'N-1');
  const over = world(t, { goal: 'steady', share: 50 });
  over.limits({ week_pct: 60 }); over.sample(16);
  assert.equal(over.claim(), undefined);
  assert.equal(over.wait().cause_code, 'waiting_pace');
  assert.match(over.wait().cause_plain, /16% of the weekly limit is used, and this loop may use 15% by now/);
  assert.equal(over.hold()!.until, reaches(16, 30));
  // All of the loop's share of the limit is used, under the limit itself: the pace waits for the reset.
  over.sample(40);
  assert.equal(codeOf(over), 'waiting_pace');
  assert.equal(over.hold()!.until, RESETS);
});

test('what is kept for another loop is taken of the lowered line, and is named only when it is the cause', (t) => {
  // Halfway: the line to 60 is at 30, and 22.5 of it is the Build loop's when a quarter is kept.
  for (const [goal, share, line] of [['week', 100, 30], ['steady', 50, 15]] as const) {
    const w = world(t, { goal, share, reserve: 25 });
    w.limits({ week_pct: 60 });
    w.sample(line * 0.75);
    assert.equal(w.hold(), undefined, goal);
    w.sample(line * 0.75 + 1);
    assert.equal(codeOf(w), 'waiting_reserve', goal);
    assert.equal(w.hold()!.until, reaches(line * 0.75 + 1, line * 2 * 0.75), goal);
    w.sample(line);
    assert.equal(codeOf(w), 'waiting_reserve', `${goal}: the whole line would still run`);
    w.sample(line + 1);
    assert.equal(codeOf(w), 'waiting_pace', `${goal}: the line holds it without the reserve too`);
    w.sample(60);
    assert.equal(codeOf(w), 'waiting_own_limit', goal);
  }
});

test("at or over the weekly limit, and with a limit of nothing, the wait is the owner's own limit", (t) => {
  for (const goal of ['week', 'steady', 'fast', 'full', 'five_hour', 'half']) {
    for (const reserve of [0, 25]) {
      for (const [limit, used] of [[60, 60], [60, 75], [60, 100], [0, 0], [0, 5]] as const) {
        const w = world(t, { goal, share: 50, reserve });
        w.limits({ week_pct: limit }); w.sample(used);
        const label = `${goal}, reserve ${reserve}, ${used} of ${limit}`;
        assert.equal(w.claim(), undefined, label);
        assert.equal(w.wait().cause_code, 'waiting_own_limit', label);
        assert.equal(w.hold()!.until, RESETS, label);
      }
    }
  }
});

test("a limit of one provider's own moves only the line of that provider", (t) => {
  const vb = { id: 'vb', kind: 'openai-compat' };
  const w = world(t);
  w.limits({ providers: { va: { week_pct: 60 } } }); w.sample(31); w.sample(31, 'vb');
  assert.equal(codeOf(w), 'waiting_pace');
  assert.equal(w.hold(vb), undefined, "vb's line still ends at 100");
  addTask(w.db, 'N-2', 2, { files: ['two'] }); w.give('N-2', 'eb');
  assert.equal(w.claim(), 'N-2');
  assert.equal(w.wait().cause_code, 'waiting_pace');

  w.limits({ week_pct: 60, providers: { vb: { week_pct: null } } });
  assert.equal(codeOf(w), 'waiting_pace');
  assert.equal(w.hold(vb), undefined, "null lifts the general limit from vb's line");

  // Work that names no provider is paced by the highest figure, and so by the limit of the provider that reported it.
  w.sample(20, 'vb');
  w.limits({ providers: { va: { week_pct: 60 } } });
  assert.equal(codeOf(w, { id: null, kind: null }), 'waiting_pace');
  w.limits({ providers: { vb: { week_pct: 60 } } });
  assert.equal(codeOf(w, { id: null, kind: null }), undefined);
});

test('with no limit, and with a limit of the whole week, every decision is as before', (t) => {
  const w = world(t, { share: 50 });
  // As before: at half the week Make the week last is at 50, and a steady loop with a share of 50 at 25.
  for (const [goal, under, over] of [['week', 50, 51], ['steady', 25, 26]] as const) {
    w.db.prepare("UPDATE loops SET goal=? WHERE id='p1'").run(goal);
    w.sample(under); assert.equal(w.hold(), undefined, goal);
    w.sample(over); assert.equal(codeOf(w), 'waiting_pace', goal);
  }
  for (const goal of ['week', 'steady', 'fast', 'full', 'five_hour', 'half']) {
    for (const reserve of [0, 25]) {
      w.db.prepare("UPDATE loops SET goal=? WHERE id='p1'").run(goal);
      w.reserve(reserve);
      for (const used of [0, 19, 26, 38, 51, 80, 99]) {
        w.sample(used);
        w.limits();
        const before = w.hold();
        for (const limit of [100, 150]) {
          w.limits({ week_pct: limit });
          assert.deepEqual(w.hold(), before, `${goal}, reserve ${reserve}, ${used}%, limit ${limit}`);
        }
      }
    }
  }
});

test('the modes with no weekly line decide the same with and without a weekly limit, under that limit', (t) => {
  const w = world(t);
  // The 5-hour window has one hour left, so its line is at 80, and at 40 for Leave room for me.
  let held = 0;
  for (const goal of ['five_hour', 'half', 'full', 'fast']) {
    for (const reserve of [0, 25]) {
      w.db.prepare("UPDATE loops SET goal=? WHERE id='p1'").run(goal);
      w.reserve(reserve);
      for (const week of [0, 31, 59]) {
        for (const five of [10, 41, 70, 81, 100]) {
          w.sample(week); w.sample(five, 'va', 'five_hour', T0 + HOUR);
          w.limits();
          const before = w.hold();
          if (before) held++;
          w.limits({ week_pct: 60 });
          assert.deepEqual(w.hold(), before, `${goal}, reserve ${reserve}, week ${week}%, 5 hours ${five}%`);
        }
      }
    }
  }
  assert.ok(held > 0, 'some of these decisions were waits');
});
