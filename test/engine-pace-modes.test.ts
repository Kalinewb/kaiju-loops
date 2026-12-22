import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { WAIT_CODES } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// T0 is Sunday 10:00. The 5-hour window is halfway through at T0; the week too.
const FIVE_STARTS = T0 - 2.5 * HOUR;
const FIVE_RESETS = T0 + 2.5 * HOUR; // 12:30
const WEEK_RESETS = T0 + 3.5 * DAY;
// At 60% of the 5-hour window a loop on Steady may start again when the line reaches 60%.
const FIVE_NEXT = FIVE_STARTS + 0.6 * 5 * HOUR; // 10:30
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } };

function world(goal: string, share = 100) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  s.db.prepare('UPDATE loops SET goal=?, week_share=?').run(goal, share);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  const sample = (window: 'week' | 'five_hour', used: number, resets: number | null, at = T0) => {
    s.db.prepare('INSERT OR IGNORE INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run('v-claude-code', 'claude-code', 'claude-code', T0);
    s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run('v-claude-code', window, used, resets, at);
  };
  const wait = (taskId: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', taskId);
  const toReview = () => { w.finish(w.claim()!, BUILD_OK); w.finish(w.claim()!, { outcome: 'passed' }); };
  const w = { s, c, ctx, m, claim, finish, sample, wait, toReview };
  return w;
}
type World = ReturnType<typeof world>;
const kindOf = (job: ClaimedJob | null) => job?.payload.kind;

function assertWaits(w: World) {
  const waits = all<any>(w.s.db, "SELECT * FROM phases WHERE phase LIKE 'waiting%'");
  assert.ok(waits.length > 0);
  for (const p of waits) {
    assert.ok(WAIT_CODES.includes(p.cause_code), `${p.phase}: ${p.cause_code}`);
    assert.ok(p.cause_tech && p.cause_plain, `${p.phase} has both wordings`);
    assert.notEqual(p.cause_tech, p.cause_plain);
  }
}

test('Steady: ahead of the 5-hour line nothing starts, with a cause in plain words, until the line catches up', (t) => {
  const w = world('five_hour'); t.after(w.s.close);
  w.sample('five_hour', 60, FIVE_RESETS);
  assert.equal(w.claim(), null);
  const p = w.wait('N-1');
  assert.equal(p.phase, 'waiting_start'); assert.equal(p.cause_code, 'waiting_pace');
  assert.match(p.cause_plain, /5-hour/);
  assert.equal(p.cause_tech, 'five-hour pace: 60% of 50% used · next start 10:30');
  assert.equal(p.cause_plain, 'Keeping a steady pace inside the 5-hour limit: 60% of the 5-hour limit is used, and this loop may use 50% by now, so the next task starts at 10:30.');
  w.c.now = FIVE_NEXT - 1; assert.equal(w.claim(), null);
  w.c.now = FIVE_NEXT;
  assert.equal(kindOf(w.claim()), 'build');
  assert.equal(w.wait('N-1').phase, 'building');
  assertWaits(w);
});

test('Steady ignores the week until it is used up', (t) => {
  const ok = world('five_hour'); t.after(ok.s.close);
  ok.sample('week', 99, WEEK_RESETS);
  assert.equal(kindOf(ok.claim()), 'build');
  const full = world('five_hour'); t.after(full.s.close);
  full.sample('week', 100, WEEK_RESETS);
  assert.equal(full.claim(), null);
  const p = full.wait('N-1');
  assert.equal(p.phase, 'waiting_limit'); assert.equal(p.cause_code, 'waiting_limit');
  assert.match(p.cause_tech, /\(week\)/);
  assert.equal(p.cause_plain, "Waiting for the AI plan's usage limit to reset at 22:00 on Wednesday.");
  full.c.now = WEEK_RESETS; assert.equal(kindOf(full.claim()), 'build');
  assertWaits(full);
});

test('Leave room for me: runs at 20% and waits at 30% halfway through the window', (t) => {
  const low = world('half'); t.after(low.s.close);
  low.sample('five_hour', 20, FIVE_RESETS);
  assert.equal(kindOf(low.claim()), 'build');
  const high = world('half'); t.after(high.s.close);
  high.sample('five_hour', 30, FIVE_RESETS);
  assert.equal(high.claim(), null);
  const p = high.wait('N-1');
  assert.equal(p.phase, 'waiting_start'); assert.equal(p.cause_code, 'waiting_pace');
  assert.match(p.cause_plain, /5-hour/);
  // 30% of half the window: the line reaches 30 (of 50) at 0.6 of the window.
  high.c.now = FIVE_NEXT - 1; assert.equal(high.claim(), null);
  high.c.now = FIVE_NEXT; assert.equal(kindOf(high.claim()), 'build');
  assertWaits(high);
});

test('Full speed starts at 99% of the 5-hour window and waits for its reset at 100%', (t) => {
  const a = world('full'); t.after(a.s.close);
  a.sample('five_hour', 99, FIVE_RESETS);
  assert.equal(kindOf(a.claim()), 'build');
  const b = world('full'); t.after(b.s.close);
  b.sample('five_hour', 100, FIVE_RESETS);
  assert.equal(b.claim(), null);
  const p = b.wait('N-1');
  assert.equal(p.phase, 'waiting_limit'); assert.equal(p.cause_code, 'waiting_limit');
  assert.match(p.cause_tech, /\(five_hour\)/);
  assert.match(p.cause_tech, /until 12:30/);
  b.c.now = FIVE_RESETS - 1; assert.equal(b.claim(), null);
  b.c.now = FIVE_RESETS; assert.equal(kindOf(b.claim()), 'build');
  assertWaits(b);
});

test('Make the week last waits like a steady loop with the whole week as its share', (t) => {
  const mode = world('week'); t.after(mode.s.close);
  const steady = world('steady', 100); t.after(steady.s.close);
  for (const x of [mode, steady]) { x.sample('week', 60, WEEK_RESETS); assert.equal(x.claim(), null); }
  const a = mode.wait('N-1'); const b = steady.wait('N-1');
  assert.equal(a.phase, 'waiting_start');
  for (const k of ['phase', 'cause_code', 'cause_tech', 'cause_plain'] as const) assert.equal(a[k], b[k], k);
  assert.doesNotMatch(a.cause_plain, /5-hour/);
  // The same time of the next start.
  const next = T0 - 3.5 * DAY + 0.6 * 7 * DAY;
  for (const x of [mode, steady]) { x.c.now = next - 1; assert.equal(x.claim(), null); x.c.now = next; assert.equal(kindOf(x.claim()), 'build'); }
  assertWaits(mode);
});

test('a steady loop still does not look at the 5-hour figure', (t) => {
  const w = world('steady', 50); t.after(w.s.close);
  w.sample('five_hour', 99, FIVE_RESETS);
  assert.equal(kindOf(w.claim()), 'build');
});

test('a queued review in a Steady loop is held the same way; merges and checks go on', (t) => {
  const w = world('five_hour'); t.after(w.s.close);
  w.toReview();
  w.sample('five_hour', 60, FIVE_RESETS);
  assert.equal(w.claim(), null);
  assert.equal(one<any>(w.s.db, "SELECT state FROM jobs WHERE kind='review'").state, 'queued');
  assert.equal(w.wait('N-1').cause_code, 'waiting_pace');
  assert.match(w.wait('N-1').cause_plain, /5-hour limit.*starts at 10:30\.$/);
  addTask(w.s.db, 'N-9', 9, { files: ['nine'] });
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, task_id, attempt_id, machine_id, state, priority, payload, created_at) SELECT 'm1','merge',project_id,task_id,attempt_id,machine_id,'queued',priority,payload,created_at FROM jobs WHERE kind='review'").run();
  assert.equal(w.claim()!.id, 'm1');
  w.c.now = FIVE_NEXT - 1; assert.equal(w.claim(), null);
  w.c.now = FIVE_NEXT;
  const review = w.claim()!;
  assert.equal(kindOf(review), 'review');
  w.finish(review, PASS);
  assertWaits(w);
});

test('no 5-hour figure, no reset time, or a finished window holds nothing', (t) => {
  const none = world('five_hour'); t.after(none.s.close);
  assert.equal(kindOf(none.claim()), 'build');
  const noReset = world('five_hour'); t.after(noReset.s.close);
  noReset.sample('five_hour', 99, null);
  assert.equal(kindOf(noReset.claim()), 'build');
  const old = world('half'); t.after(old.s.close);
  old.sample('five_hour', 99, T0 - 1);
  assert.equal(kindOf(old.claim()), 'build');
});
