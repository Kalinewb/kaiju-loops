// A running checking loop with nobody due says when it looks next, or what has to happen first, and that its last look gave
// no answer. Driven through the real address, with the engine's claims on a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { all, clock, joinMachine, makeCtx } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

/** 2026-12-20 is a Sunday. */
const at = (time: string, day = 20) => Date.parse(`2026-12-${day}T${time}:00Z`);
const SLOTS = { free_engineer_slots: 2, free_test_slots: 0 };
const OK: FinishRequest = { result: { outcome: 'ok', answer: { findings_found: [] } } };
const NO_DISK: FinishRequest = { result: { outcome: 'env_failed', detail: 'no disk' } };
const limit = (resets?: number): FinishRequest =>
  ({ result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit', ...(resets ? { resets_at: resets } : {}) } } });
const ONE = [{ template: 'polish-auditor', count: 1 }];
const TWO = [...ONE, { template: 'security-auditor', count: 1 }];
const RULE_CODE = /every_|queue_low|ideas_low|on_ask|_/;

async function world(t: TestContext, o: { wakes?: string; wakes_arg?: number; people?: typeof ONE } = {}) {
  const c = clock();
  c.now = at('12:00');
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const m = joinMachine(s.db, 'Laptop', c.now);
  s.db.prepare('UPDATE machines SET engineer_slots=2, last_seen_at=?').run(c.now);
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: m.machine_id });
  const project = made.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${project}/finish`)).status, 200);
  const added = await s.call('POST', `/api/projects/${project}/loops`,
    { name: 'Release check', job: 'check', wakes: o.wakes ?? 'every_change', wakes_arg: o.wakes_arg, people: o.people ?? ONE });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const loop = added.json.id as string;
  assert.equal((await s.call('POST', `/api/project-loops/${loop}/start`)).status, 200);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code','[]',?)").run(c.now);
  s.db.prepare("UPDATE people SET provider_id='v1' WHERE loop_id=?").run(loop);

  let merges = 0;
  /** A task merged now. */
  const merge = () => {
    const id = `t${++merges}`;
    c.tick(1);
    s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, checks, stage_since, merged_at, created_at, updated_at) VALUES (?,?,?,'T','merged',json_array(json_object('cmd','true','expect','exit0')),?,?,?,?)")
      .run(id, project, merges, c.now, c.now, c.now, c.now);
    s.db.prepare("INSERT INTO events (project_id, task_id, at, kind, actor_kind, text_code, text_tech, text_plain) VALUES (?,?,?,'merged','system','m','m','m')")
      .run(project, id, c.now);
  };
  merge();

  const ctx = makeCtx(s.db, c);
  const claim = (time: string, day?: number) => {
    c.now = at(time, day);
    s.db.prepare('UPDATE machines SET last_seen_at=?').run(c.now);
    return claimWork(ctx, m.machine_id, SLOTS);
  };
  const look = (time: string, body: FinishRequest, day?: number) => {
    const job = claim(time, day);
    assert.ok(job, `a look was expected at ${time}`);
    c.tick(1);
    finishWork(ctx, m.machine_id, job.id, body);
  };
  const stored = () => ['loops', 'people', 'jobs', 'tasks', 'ideas', 'phases', 'events', 'changes', 'limit_samples']
    .map((table) => all<Record<string, unknown>>(s.db, `SELECT * FROM ${table}`).map((row) => ({ ...row })));
  /** The loop's reason as listed at `time`: reading writes nothing, and the plain text holds no code. */
  const reason = async (time: string, day?: number) => {
    c.now = at(time, day);
    s.db.prepare('UPDATE machines SET last_seen_at=?').run(c.now);
    const before = stored();
    const r = await s.call('GET', `/api/projects/${project}/loops`);
    assert.equal(r.status, 200);
    assert.deepEqual(stored(), before, 'reading a loop wrote something');
    const said = r.json.loops.find((l: ProjectLoopEntry) => l.id === loop).reason as ReturnType<typeof words>;
    assert.doesNotMatch(said.plain, RULE_CODE);
    return said;
  };
  return { db: s.db, project, claim, look, reason, merge, clock: c };
}

for (const [o, time, day, named] of [
  [{ wakes: 'daily' }, '13:00', 21, '13:00 on Monday'],
  [{ wakes: 'every_minutes', wakes_arg: 30 }, '13:30', 20, '13:30'],
] as const) {
  test(`${o.wakes}: the time of the next look is named, and no look is handed out before it`, async (t) => {
    const w = await world(t, o);
    w.look('13:00', { result: { outcome: 'error', detail: 'unreadable' } });
    w.db.prepare("UPDATE jobs SET result=json_set(result,'$.found',1)").run();
    const said = await w.reason('13:05');
    assert.deepEqual(said, words('loop_check_waiting', { wakes: o.wakes, next: named }));
    assert.equal(said.plain, `Running. It looks around again at ${named}.`);
    assert.match(said.tech, new RegExp(`${o.wakes}.*${named}`));
    const before = new Date(at(time, day) - 60_000).toISOString();
    assert.equal(w.claim(before.slice(11, 16), Number(before.slice(8, 10))), null);
    assert.ok(w.claim(time, day));
  });
}

test('a rule that waits for something to happen says what, and names no time', async (t) => {
  const changes = await world(t);
  changes.look('13:00', OK);
  const next = await changes.reason('13:05');
  assert.deepEqual(next, words('loop_check_waiting', { wakes: 'every_change' }));
  assert.equal(next.plain, 'Running. It looks around after the next change.');

  const five = await world(t, { wakes: 'every_n_merges', wakes_arg: 5 });
  for (let i = 0; i < 4; i++) five.merge();
  five.look('13:00', OK);
  five.clock.now = at('13:01');
  five.merge();
  five.merge();
  assert.equal((await five.reason('13:05')).plain, 'Running. It looks around after 3 more merged tasks.');
  five.clock.now = at('13:06');
  five.merge();
  five.merge();
  const one = await five.reason('13:10');
  assert.deepEqual(one, words('loop_check_waiting', { wakes: 'every_n_merges', n: 1 }));
  assert.equal(one.plain, 'Running. It looks around after 1 more merged task.');

  const queue = await world(t, { wakes: 'queue_low' });
  queue.look('13:00', OK);
  for (let i = 0; i < 3; i++) {
    queue.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, checks, stage_since, created_at, updated_at) VALUES (?,?,?,'R','ready',json_array(json_object('cmd','true','expect','exit0')),1,1,1)")
      .run(`r${i}`, queue.project, 100 + i);
  }
  assert.equal((await queue.reason('13:05')).plain, 'Running. It looks around when there is little left to build.');

  const ideas = await world(t, { wakes: 'ideas_low' });
  ideas.look('13:00', OK);
  for (let i = 0; i < 3; i++) {
    ideas.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES (?,?,'I',1)").run(`i${i}`, ideas.project);
  }
  assert.equal((await ideas.reason('13:05')).plain, 'Running. It looks around when ideas run low.');
});

test('a look that made nothing in a loop that looks every 10 minutes is followed a day later', async (t) => {
  const w = await world(t, { wakes: 'every_minutes' });
  w.look('13:00', OK);
  assert.deepEqual(await w.reason('13:05'), words('loop_check_waiting', { wakes: 'every_minutes', next: '13:00 on Monday' }));
  assert.equal(w.claim('12:59', 21), null);
  assert.ok(w.claim('13:00', 21));
});

test('a daily loop that hit a limit says so with the next time, or with the reset when that is later', async (t) => {
  const w = await world(t, { wakes: 'daily' });
  w.look('13:00', limit(at('15:00')));
  const said = await w.reason('13:05');
  assert.deepEqual(said, words('loop_check_missed', { cause: 'limit', wakes: 'daily', next: '13:00 on Monday' }));
  assert.equal(said.plain, 'Running. The last look gave no answer, because the AI plan has reached its usage limit. It looks again at 13:00 on Monday.');

  const late = await world(t, { wakes: 'daily' });
  late.look('13:00', limit(at('15:00', 21)));
  assert.deepEqual(await late.reason('13:05'), words('loop_check_missed', { cause: 'limit', wakes: 'daily', next: '15:00 on Monday' }));
  assert.equal(late.claim('14:59', 21), null);
  assert.ok(late.claim('15:00', 21));
});

test('a limit without a known reset names no time', async (t) => {
  // Every 10 minutes, so that the look would be due while the limit still holds.
  const w = await world(t, { wakes: 'every_minutes' });
  w.look('13:00', limit());
  const said = await w.reason('13:05');
  assert.deepEqual(said, words('loop_check_missed', { cause: 'limit' }));
  assert.equal(said.plain, 'Running. The last look gave no answer, because the AI plan has reached its usage limit. It looks again later.');
});

test('after a look with an answer the last failure is not named any more', async (t) => {
  const w = await world(t, { wakes: 'daily' });
  w.look('13:00', NO_DISK);
  assert.equal((await w.reason('13:05')).code, 'loop_check_missed');
  w.look('13:00', OK, 21);
  assert.deepEqual(await w.reason('13:05', 21), words('loop_check_waiting', { wakes: 'daily', next: '13:00 on Tuesday' }));
});

test('of two people the one who looks first decides', async (t) => {
  const w = await world(t, { wakes: 'daily', people: TWO });
  w.look('13:00', OK);
  w.look('14:00', NO_DISK);
  assert.deepEqual(await w.reason('14:05'), words('loop_check_waiting', { wakes: 'daily', next: '13:00 on Monday' }));
  // The other way round, the one whose look failed is first.
  const jobs = all<{ id: string; created_at: number }>(w.db, 'SELECT id, created_at FROM jobs ORDER BY created_at');
  w.db.prepare('UPDATE jobs SET created_at=? WHERE id=?').run(at('14:00'), jobs[0]!.id);
  w.db.prepare('UPDATE jobs SET created_at=? WHERE id=?').run(at('13:00'), jobs[1]!.id);
  assert.deepEqual(await w.reason('14:05'), words('loop_check_missed', { cause: 'machine', wakes: 'daily', next: '13:00 on Monday' }));
});
