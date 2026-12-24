// A running checking loop says that it is looking while its look is open, and the time it names counts the pace of the loop
// and a usage limit as the claim does. Driven through the real address, with the engine's claims on a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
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
const ONE = [{ template: 'polish-auditor', count: 1 }];
const TWO = [...ONE, { template: 'security-auditor', count: 1 }];
const RULE_CODE = /every_|queue_low|ideas_low|on_ask|_/;
const HALF_HOUR = { wakes: 'every_minutes', wakes_arg: 30 };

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
  /** A look that found something, so that the loop's own rule says when the next one is. */
  const answered = (time: string) => {
    look(time, OK);
    s.db.prepare("UPDATE jobs SET result=json_set(result,'$.found',1) WHERE json_extract(result,'$.outcome')='ok'").run();
  };
  /** Ends a claimed look with an answer. */
  const finish = (job: { id: string }) => {
    c.tick(1);
    finishWork(ctx, m.machine_id, job.id, OK);
  };
  /** A usage limit of the provider, hit by another job at `time`; without `resets` its end is not known. */
  const limited = (time: string, resets?: string, resetsDay?: number) => {
    const id = createJob(s.db, { kind: 'role', projectId: project, machineId: m.machine_id, priority: 0, payload: { role_name: 'lead', role: { provider_kind: 'claude-code' }, provider_id: 'v1' } }, at(time));
    s.db.prepare("UPDATE jobs SET state='done', result=?, ended_at=? WHERE id=?")
      .run(JSON.stringify({ outcome: 'limit', limit: { window: 'five_hour', ...(resets ? { resets_at: at(resets, resetsDay) } : {}) } }), at(time), id);
  };
  /** A week's figure that holds the loop's steady pace (half of a week that began on the 16th) until `time`. */
  const paced = (time: string, day?: number) => {
    const startsAt = at('00:00', 16);
    const week = 7 * 86_400_000;
    s.db.prepare("INSERT INTO limit_samples (provider_id, \"window\", used_pct, resets_at, at) VALUES ('v1','week',?,?,?)")
      .run(50 * (at(time, day) - 1000 - startsAt) / week, startsAt + week, c.now);
  };
  return { ...s, project, loop, claim, look, answered, finish, limited, paced, reason, merge, clock: c };
}

test('a loop that looks every 30 minutes says that it is looking from the claim until the look ends', async (t) => {
  const w = await world(t, HALF_HOUR);
  const job = w.claim('13:00');
  assert.ok(job);
  const said = await w.reason('13:01');
  assert.deepEqual(said, words('loop_check_looking', { own: true }));
  assert.equal(said.plain, 'Running. It is looking around now.');
  assert.doesNotMatch(said.tech, /asked/);
  w.db.prepare("UPDATE jobs SET state='queued', lease_until=NULL").run();
  assert.equal((await w.reason('13:02')).plain, 'Running. It is looking around now.');
  w.db.prepare("UPDATE jobs SET state='leased', lease_until=?").run(at('14:00'));
  w.finish(job);
  w.db.prepare("UPDATE jobs SET result=json_set(result,'$.found',1)").run();
  assert.deepEqual(await w.reason('13:05'), words('loop_check_waiting', { wakes: 'every_minutes', next: '13:30' }));
});

test('a look is named also while somebody else in the loop is due', async (t) => {
  const w = await world(t, { people: TWO });
  assert.ok(w.claim('13:00'));
  assert.equal((await w.reason('13:01')).plain, 'Running. It is looking around now.');
});

test('a look of another checking loop of the project is not this loop looking', async (t) => {
  const w = await world(t, HALF_HOUR);
  w.answered('13:00');
  const added = await w.call('POST', `/api/projects/${w.project}/loops`,
    { name: 'Other check', job: 'check', wakes: 'every_change', people: [{ template: 'security-auditor', count: 1 }] });
  assert.equal((await w.call('POST', `/api/project-loops/${added.json.id}/start`)).status, 200);
  w.db.prepare("UPDATE people SET provider_id='v1' WHERE loop_id=?").run(added.json.id);
  assert.ok(w.claim('13:05'));
  assert.deepEqual(await w.reason('13:06'), words('loop_check_waiting', { wakes: 'every_minutes', next: '13:30' }));
  assert.deepEqual(await w.reason('13:30'), words('loop_check_open'));
});

test("the week's pace that holds the next person beyond their own time is named with its time", async (t) => {
  const w = await world(t, HALF_HOUR);
  w.answered('13:00');
  w.paced('14:00');
  const said = await w.reason('13:05');
  assert.deepEqual(said, words('loop_check_pace', { next: '14:00', notDue: true }));
  assert.equal(said.plain, "Running. The loop's pace holds the next look back until 14:00.");
  assert.doesNotMatch(said.tech, /due/);
  // Once due, it is the same time.
  assert.deepEqual(await w.reason('13:35'), words('loop_check_pace', { next: '14:00' }));
  assert.equal(w.claim('13:59'), null);
  assert.ok(w.claim('14:00'));
});

test('a pace that ends before the own time changes nothing', async (t) => {
  const w = await world(t, HALF_HOUR);
  w.answered('13:00');
  w.paced('13:15');
  assert.deepEqual(await w.reason('13:05'), words('loop_check_waiting', { wakes: 'every_minutes', next: '13:30' }));
  assert.equal(w.claim('13:29'), null);
  assert.ok(w.claim('13:30'));
});

test('the pace goes before the words about a look without an answer', async (t) => {
  const w = await world(t, { wakes: 'daily' });
  w.look('13:00', NO_DISK);
  assert.equal((await w.reason('13:05')).code, 'loop_check_missed');
  w.paced('15:00', 21);
  assert.deepEqual(await w.reason('13:05'), words('loop_check_pace', { next: '15:00 on Monday', notDue: true }));
  assert.equal(w.claim('14:59', 21), null);
  assert.ok(w.claim('15:00', 21));
});

test('after a look with an answer a usage limit without a known end names the provider and no time', async (t) => {
  for (const o of [HALF_HOUR, { wakes: 'every_change' }]) {
    const w = await world(t, o);
    w.answered('13:00');
    w.limited('13:04');
    const said = await w.reason('13:05');
    assert.deepEqual(said, words('loop_check_limit', { notDue: true }));
    assert.equal(said.plain, 'Running. The AI plan has reached its usage limit.');
    // The limit is over 15 minutes after it was hit.
    assert.deepEqual(await w.reason('13:20'), o === HALF_HOUR
      ? words('loop_check_waiting', { wakes: 'every_minutes', next: '13:30' })
      : words('loop_check_waiting', { wakes: 'every_change' }));
  }
});

test('a limit that holds only one of the people is not named for the loop', async (t) => {
  const w = await world(t, { people: TWO });
  w.answered('13:00');
  w.answered('13:01');
  w.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v2','codex-cli','Codex','[]',1)").run();
  w.db.prepare("UPDATE people SET provider_id='v2' WHERE loop_id=? AND template='security-auditor'").run(w.loop);
  w.limited('13:04');
  assert.equal((await w.reason('13:05')).code, 'loop_check_waiting');
});

test('with both a usage limit and the pace, the limit is named', async (t) => {
  for (const [resets, until] of [[undefined, undefined], ['13:45', '13:45'], ['16:00', '16:00']]) {
    const w = await world(t, HALF_HOUR);
    w.answered('13:00');
    w.paced('15:00');
    w.limited('13:04', resets);
    assert.deepEqual(await w.reason('13:05'), words('loop_check_limit', { until, notDue: true, ...(until === '13:45' && { pace: '15:00' }) }));
    // A limit that outlasts the pace is what the claim waits for.
    if (resets === '16:00') {
      assert.equal(w.claim('15:00'), null);
      assert.ok(w.claim('16:00'));
    }
  }
});

test('a limit that ends after the pace is named, also after a look without an answer', async (t) => {
  const w = await world(t, { wakes: 'daily' });
  w.look('13:00', NO_DISK);
  w.paced('15:00', 21);
  w.limited('13:04', '16:00', 21);
  assert.deepEqual(await w.reason('13:05'), words('loop_check_limit', { until: '16:00 on Monday', notDue: true }));
  assert.equal(w.claim('15:59', 21), null);
  assert.ok(w.claim('16:00', 21));
});

test('a loop that looks when asked says what it said before, and reading writes nothing', async (t) => {
  const w = await world(t, { wakes: 'on_ask' });
  assert.deepEqual(await w.reason('13:00'), words('loop_check_on_ask'));
  assert.equal((await w.call('POST', `/api/project-loops/${w.loop}/ask`)).status, 200);
  w.paced('15:00');
  assert.equal((await w.reason('13:01')).code, 'loop_check_pace');
  w.db.prepare('DELETE FROM limit_samples').run();
  assert.ok(w.claim('13:02'));
  const said = await w.reason('13:03');
  assert.deepEqual(said, words('loop_check_looking'));
  assert.equal(said.plain, 'Running. You asked it to look around, and it is looking now.');
});
