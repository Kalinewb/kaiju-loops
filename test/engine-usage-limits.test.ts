// The owner's weekly and daily limits in the engine (server/engine/usage-limits.ts): every build, review and split waits at
// the limit, also in a loop at full speed, says which limit and until when, and goes on after midnight or the reset.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork, paceHold } from '../server/engine/claim.ts';
import { setPhase } from '../server/engine/apply.ts';
import { finishWork } from '../server/engine/report.ts';
import { providerUse, usageLimitWait } from '../server/engine/usage-limits.ts';
import type { ClaimedJob, JobResult, RolePayload } from '../shared/runner-api.ts';
import { WAIT_CODES } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Wednesday 10:00. The provider's week ends on Saturday 22:00; the dollar week runs from Monday 00:00.
const NOW = Date.parse('2026-12-23T10:00:00Z');
const RESET = Date.parse('2026-12-26T22:00:00Z');
const MIDNIGHT = Date.parse('2026-12-24T00:00:00Z');
const MONDAY = Date.parse('2026-12-28T00:00:00Z');
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } };

interface Wait { phase: string; cause_code: string; cause_tech: string; cause_plain: string }

/** A running loop at full speed with one ready task, N-1, of an engineer on provider 'va'. 'vb' has nobody yet. */
async function world(t: TestContext, o: { goal?: string } = {}) {
  const c = clock(NOW);
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c, s.dir);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5, test_slots=5').run();
  seedProject(s.db, machine, { engineersMax: 5, files: ['one'] });
  s.db.exec("UPDATE projects SET setup_state='ready'");
  s.db.prepare('UPDATE loops SET goal=?').run(o.goal ?? 'full');
  const provider = (id: string, kind = 'claude-code') => s.db.prepare('INSERT OR IGNORE INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(id, kind, id, T0);
  provider('va'); provider('vb', 'openai-compat');
  for (const [id, v] of [['ea', 'va'], ['eb', 'vb']]) s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, working) VALUES (?,'p1','engineer',?,?,1)").run(id!, id!, v!);
  const give = (task: string, person: string) => s.db.prepare("UPDATE tasks SET assignee_person_id=?, assign_mode='manual' WHERE id=?").run(person, task);
  give('N-1', 'ea');
  const task = (n: number, person = 'ea') => { addTask(s.db, `N-${n}`, n, { files: [`f${n}`] }); give(`N-${n}`, person); return `N-${n}`; };
  const limits = (value: unknown) => s.db.prepare("INSERT INTO settings (key, value) VALUES ('usage_limits', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(typeof value === 'string' ? value : JSON.stringify(value));
  /** A weekly figure the provider reported. */
  const sample = (used: number, at = NOW, id = 'va', resets: number | null = RESET) =>
    s.db.prepare(`INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,'week',?,?,?)`).run(id, used, resets, at);
  let runs = 0;
  /** A finished model run that cost this much. */
  const spent = (usd: number, at = NOW, id = 'va') => s.db.prepare("INSERT INTO model_runs (id, role, provider_id, started_at, ended_at, cost_usd) VALUES (?,'build',?,?,?,?)")
    .run(`run-${++runs}`, id, at - 1000, at, usd);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machine, job.id, { result });
  const wait = (id = 'N-1') => one<Wait>(s.db, 'SELECT phase, cause_code, cause_tech, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const card = async (id = 'N-1') => ((await s.call('GET', '/api/now?since=0')).json.cards as { id: string; status: { plain: string } }[]).find((x) => x.id === id)!.status.plain;
  return { ...s, c, ctx, machine, provider, task, give, limits, sample, spent, claim, finish, wait, card };
}
type World = Awaited<ReturnType<typeof world>>;
const taskOf = (job: ClaimedJob | null) => job?.payload.task.id;

function assertHeld(w: World, plain: string, id = 'N-1') {
  const p = w.wait(id);
  assert.equal(p.cause_code, 'waiting_own_limit', JSON.stringify(p));
  assert.equal(p.phase, 'waiting_start');
  assert.ok((WAIT_CODES as readonly string[]).includes(p.cause_code));
  assert.equal(p.cause_plain, plain);
  assert.notEqual(p.cause_tech, p.cause_plain);
}

/** The figures that put provider 'va' at `used` of one of the four limits, set to 20. */
const FOUR = [
  { key: 'week_pct', put: (w: World, used: number) => w.sample(used), until: RESET,
    plain: (used: number) => `Your weekly limit is reached: ${used}% of the AI plan's week was used, and you allow 20%. Work goes on at 22:00 on Saturday.` },
  { key: 'day_pct', put: (w: World, used: number) => { w.sample(30, NOW - DAY); w.sample(30 + used); }, until: MIDNIGHT,
    plain: (used: number) => `Your daily limit is reached: ${used}% of the AI plan's week was used today, and you allow 20% a day. Work goes on at 00:00 on Thursday.` },
  // Monday's and today's runs make the week's sum.
  { key: 'week_usd', put: (w: World, used: number) => { w.spent(15, NOW - 2 * DAY); w.spent(used - 15); }, until: MONDAY,
    plain: (used: number) => `Your weekly limit is reached: ${used} dollars were spent this week, and you allow 20 dollars a week. Work goes on at 00:00 on Monday.` },
  { key: 'day_usd', put: (w: World, used: number) => { w.spent(100, NOW - DAY); w.spent(used); }, until: MIDNIGHT,
    plain: (used: number) => `Your daily limit is reached: ${used} dollars were spent today, and you allow 20 dollars a day. Work goes on at 00:00 on Thursday.` },
];

for (const l of FOUR) {
  test(`${l.key}: under it the build starts`, async (t) => {
    const w = await world(t);
    w.limits({ [l.key]: 20 }); l.put(w, 19);
    assert.equal(taskOf(w.claim()), 'N-1');
  });

  for (const used of [20, 27]) {
    test(`${l.key}: at ${used} of 20 a loop at full speed waits, says why, and goes on when the time has come`, async (t) => {
      const w = await world(t);
      w.limits({ [l.key]: 20 }); l.put(w, used);
      assert.equal(w.claim(), null);
      assertHeld(w, l.plain(used));
      assert.ok((await w.card()).startsWith(l.plain(used)), 'the card says it');
      w.c.now = l.until - 1;
      assert.equal(w.claim(), null);
      w.c.now = l.until;
      assert.equal(taskOf(w.claim()), 'N-1');
      assert.equal(w.wait().phase, 'building');
      assert.doesNotMatch(await w.card(), /limit/);
    });
  }
}

test('a day is measured from before midnight, from nothing in a new week, else from the first figure of today', async (t) => {
  const day = async (put: (w: World) => void) => {
    const w = await world(t);
    put(w);
    const use = providerUse(w.db, 'va', w.c.now);
    assert.equal(use.unit, 'pct');
    return use;
  };
  assert.equal((await day((w) => { w.sample(10, NOW - 2 * DAY); w.sample(40, NOW - DAY); w.sample(45, NOW - HOUR); w.sample(52); })).day?.used, 12);
  assert.equal((await day((w) => { w.sample(45, NOW - HOUR); w.sample(52); })).day?.used, 7, 'no figure before midnight');
  // The week ends next Wednesday at 05:00, so it began today at 05:00.
  const fresh = await day((w) => { w.sample(90, NOW - DAY, 'va', NOW - 5 * HOUR); w.sample(3, NOW - HOUR, 'va', NOW + 7 * DAY - 5 * HOUR); w.sample(8, NOW, 'va', NOW + 7 * DAY - 5 * HOUR); });
  assert.equal(fresh.day?.used, 8, 'the week began today');
  assert.equal((await day((w) => w.sample(52, NOW - DAY))).day?.used, 0, 'nothing reported today');
  assert.equal((await day((w) => { w.sample(40, NOW - DAY); w.sample(52, NOW, 'va', null); })).day?.used, 12, 'a report without a reset time');
  assert.equal((await day((w) => w.sample(99, NOW - 8 * DAY, 'va', NOW - DAY))).week, undefined, 'a week that has ended');
  assert.equal((await day((w) => w.sample(99, NOW, 'va', null))).week, undefined, 'no reset time was ever named');
});

test("a day wait ends at the plan's reset when that is sooner, and a week that has ended holds nothing", async (t) => {
  const w = await world(t);
  const reset = NOW + 2 * HOUR;
  w.limits({ day_pct: 5 });
  w.sample(50, NOW - DAY, 'va', reset); w.sample(60, NOW, 'va', reset);
  assert.equal(w.claim(), null);
  assert.match(w.wait().cause_plain, /Work goes on at 12:00\.$/);
  w.c.now = reset;
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('of two waits the later one counts', async (t) => {
  const w = await world(t);
  w.limits({ week_pct: 50, day_pct: 5 });
  w.sample(40, NOW - DAY); w.sample(60);
  assert.equal(w.claim(), null);
  assert.match(w.wait().cause_plain, /^Your weekly limit .* Work goes on at 22:00 on Saturday\.$/);
});

test('a provider that reports the weekly figure is judged by percent only', async (t) => {
  const w = await world(t);
  w.limits({ week_usd: 1, day_usd: 1 }); w.sample(99); w.spent(500);
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('of the pace and the own limit the longer one holds', async (t) => {
  // Halfway through the week a steady loop with a share of 50 may have used 25, so 30 holds it until Thursday.
  const own = await world(t, { goal: 'steady' });
  own.limits({ week_pct: 20 }); own.sample(30);
  assert.equal(own.claim(), null);
  assert.equal(own.wait().cause_code, 'waiting_own_limit', 'the own week lasts until Saturday');
  const pace = await world(t, { goal: 'steady' });
  pace.limits({ day_pct: 5 }); pace.sample(10, NOW - DAY); pace.sample(100);
  assert.equal(pace.claim(), null);
  assert.equal(pace.wait().cause_code, 'waiting_pace', 'the pace lasts longer than the day');
});

test('a queued review waits for the limit and goes on, also when its loop is gone', async (t) => {
  for (const loop of ['there', 'gone'] as const) {
    const w = await world(t);
    w.finish(w.claim()!, BUILD_OK);
    w.finish(w.claim()!, { outcome: 'passed' });
    // With no loop on the attempt the hold is asked with the project's id, which no loop row has here.
    if (loop === 'gone') w.db.exec("UPDATE attempts SET loop_id=NULL; UPDATE people SET loop_id=NULL; UPDATE loops SET id='other'");
    w.limits({ week_pct: 20 }); w.sample(25);
    assert.equal(w.claim(), null, loop);
    assert.equal(one<{ state: string }>(w.db, "SELECT state FROM jobs WHERE kind='review'").state, 'queued', loop);
    assertHeld(w, "Your weekly limit is reached: 25% of the AI plan's week was used, and you allow 20%. Work goes on at 22:00 on Saturday.");
    w.c.now = RESET;
    const review = w.claim()!;
    assert.equal(review.payload.kind, 'review', loop);
    assert.equal(w.wait().phase, 'review');
    w.finish(review, PASS);
  }
});

test('a task that waits to be split says the limit, and is split after it', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE tasks SET stage='held', attempts_count=3 WHERE id='N-1'").run();
  setPhase(w.db, { id: 'N-1', project_id: 'p1' }, { phase: 'held', cause: { code: 'split_waiting', params: { n: 3 } } }, NOW);
  w.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, working) VALUES ('pm1','p1','pm','pm1','va',1)").run();
  w.limits({ day_usd: 2 }); w.spent(2);
  assert.equal(w.claim(), null);
  assertHeld(w, 'Your daily limit is reached: 2 dollars were spent today, and you allow 2 dollars a day. Work goes on at 00:00 on Thursday.');
  w.c.now = MIDNIGHT;
  const job = w.claim()!;
  assert.equal((job.payload as RolePayload).role_name, 'split');
  assert.equal(w.wait().cause_code, 'split_waiting');
});

test('two loops share one limit', async (t) => {
  const w = await world(t);
  w.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state, engineers_max, goal) VALUES ('m','p1','Look after','maintain',1,'running',5,'full')").run();
  w.db.exec('DELETE FROM people');
  addTask(w.db, 'N-2', 2, { files: ['two'], kind: 'fix' });
  w.db.exec('UPDATE tasks SET assignee_person_id=NULL, assign_mode=\'auto\'');
  w.limits({ week_pct: 20 }); w.sample(20);
  assert.equal(w.claim(), null);
  for (const id of ['N-1', 'N-2']) assert.equal(w.wait(id).cause_code, 'waiting_own_limit', id);
  w.c.now = RESET;
  assert.ok(w.claim()); assert.ok(w.claim());
  assert.deepEqual(all<{ loop_id: string }>(w.db, 'SELECT loop_id FROM attempts ORDER BY task_id').map((a) => a.loop_id), ['p1', 'm']);
});

test('an entry for one provider holds only that one', async (t) => {
  const w = await world(t);
  const other = w.task(2, 'eb');
  w.limits({ providers: { va: { day_usd: 1 } } });
  w.spent(5); w.spent(5, NOW, 'vb');
  assert.equal(taskOf(w.claim()), other);
  assert.equal(w.claim(), null);
  assert.equal(w.wait().cause_code, 'waiting_own_limit');

  const lifted = await world(t);
  const free = lifted.task(2, 'eb');
  lifted.limits({ day_usd: 1, providers: { vb: { day_usd: null } } });
  lifted.spent(5); lifted.spent(5, NOW, 'vb');
  assert.equal(taskOf(lifted.claim()), free, 'null lifts the general limit for that provider');
});

test("a sample provider's figures never count", async (t) => {
  const w = await world(t);
  w.provider('sample-ai', 'gemini-cli');
  w.limits({ week_pct: 1, week_usd: 1 }); w.sample(99, NOW, 'sample-ai'); w.spent(99, NOW, 'sample-ai');
  assert.equal(usageLimitWait(w.db, { id: null, kind: null }, NOW), undefined);
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('with no limits, or a damaged setting, work runs as before', async (t) => {
  for (const value of [undefined, '', 'not json', '[1]', '{"week_pct":"1"}', { week_pct: null, day_usd: null }]) {
    const w = await world(t);
    if (value !== undefined) w.limits(value);
    w.sample(99); w.spent(1000, NOW, 'vb');
    assert.equal(paceHold(w.ctx, 'p1', { id: 'va', kind: 'claude-code' }), undefined, String(value));
    assert.equal(paceHold(w.ctx, 'nothing', { id: null, kind: null }), undefined, String(value));
    assert.equal(taskOf(w.claim()), 'N-1');
  }
});
