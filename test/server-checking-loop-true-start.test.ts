// The line of a checking loop names a time only when a look can really start then: after a failed look, when both a usage
// limit and the loop's pace hold it, and for a loop whose next look has no time of its own. Driven through the real address,
// with the engine's claims on a fixed clock.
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
const CODES = /every_|queue_low|ideas_low|on_ask|_|claude-code|codex-cli|openai-compat/;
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
    assert.doesNotMatch(said.plain, CODES);
    return said;
  };
  /** A look that found something, so that the loop's own rule says when the next one is. */
  const answered = (time: string) => {
    look(time, OK);
    s.db.prepare("UPDATE jobs SET result=json_set(result,'$.found',1) WHERE json_extract(result,'$.outcome')='ok'").run();
  };
  /** A usage limit of a provider, hit by another job at `time`; without `resets` its end is not known. */
  const limited = (time: string, resets?: string, provider = 'v1') => {
    const { kind } = s.db.prepare('SELECT kind FROM providers WHERE id=?').get(provider) as { kind: string };
    const id = createJob(s.db, { kind: 'role', projectId: project, machineId: m.machine_id, priority: 0, payload: { role_name: 'lead', role: { provider_kind: kind }, provider_id: provider } }, at(time));
    s.db.prepare("UPDATE jobs SET state='done', result=?, ended_at=? WHERE id=?")
      .run(JSON.stringify({ outcome: 'limit', limit: { window: 'five_hour', ...(resets ? { resets_at: at(resets) } : {}) } }), at(time), id);
  };
  /** A week's figure that holds the loop's steady pace (half of a week that began on the 16th) until `time`. */
  const paced = (time: string, provider = 'v1') => {
    const startsAt = at('00:00', 16);
    const week = 7 * 86_400_000;
    s.db.prepare("INSERT INTO limit_samples (provider_id, \"window\", used_pct, resets_at, at) VALUES (?,'week',?,?,?)")
      .run(provider, 50 * (at(time) - 1000 - startsAt) / week, startsAt + week, c.now);
  };
  /** Another provider, which the person of `template` works with from now on. */
  const moveTo = (template: string, id: string, kind: string, name: string) => {
    s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,'[]',?)").run(id, kind, name, `http://127.0.0.1:1111/${id}`, c.now);
    s.db.prepare('UPDATE people SET provider_id=? WHERE loop_id=? AND template=?').run(id, loop, template);
  };
  const ask = async () => assert.equal((await s.call('POST', `/api/project-loops/${loop}/ask`)).status, 200);
  return { ...s, project, claim, look, answered, limited, paced, moveTo, ask, reason, merge, clock: c };
}

const limitedLook = (resets?: string): FinishRequest =>
  ({ result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit', ...(resets ? { resets_at: at(resets) } : {}) } } });

/** A loop of one of the two kinds that wait for a retry: it looks on every change, or it was asked. */
async function retrying(t: TestContext, wakes: 'every_change' | 'on_ask', body: FinishRequest = NO_DISK) {
  const w = await world(t, { wakes });
  if (wakes === 'on_ask') await w.ask();
  w.look('13:00', body);
  return { ...w, code: wakes === 'on_ask' ? 'loop_check_ask_retry' as const : 'loop_check_retry' as const };
}
const BOTH_KINDS = ['every_change', 'on_ask'] as const;

test('after a failed look a pace that outlasts the wait is named with its time, and no look starts before it', async (t) => {
  for (const wakes of BOTH_KINDS) {
    const w = await retrying(t, wakes);
    w.paced('15:00');
    const said = await w.reason('13:05');
    assert.deepEqual(said, words(w.code, { cause: 'machine', pace: true, until: '15:00' }));
    assert.match(said.plain, /gave no answer.*\. The loop's pace holds the next try back until 15:00\.$/);
    assert.doesNotMatch(said.plain, /It tries again/);
    assert.match(said.tech, /pace until 15:00/);
    assert.equal(w.claim('14:59'), null);
    assert.ok(w.claim('15:00'));
  }
});

test('a pace that ends before the next try changes neither line', async (t) => {
  for (const wakes of BOTH_KINDS) {
    const w = await retrying(t, wakes);
    w.paced('13:15');
    assert.deepEqual(await w.reason('13:05'), words(w.code, { cause: 'machine', until: '13:30' }));
    assert.equal(w.claim('13:29'), null);
    assert.ok(w.claim('13:30'));
  }
});

test('the next try counts the limit and the pace together, and a limit without a known end names no time', async (t) => {
  for (const wakes of BOTH_KINDS) {
    const paced = await retrying(t, wakes, limitedLook('13:45'));
    paced.paced('15:00');
    assert.deepEqual(await paced.reason('13:05'), words(paced.code, { cause: 'limit', pace: true, until: '15:00' }));

    const longer = await retrying(t, wakes, limitedLook('16:00'));
    longer.paced('15:00');
    assert.deepEqual(await longer.reason('13:05'), words(longer.code, { cause: 'limit', until: '16:00' }));
    assert.equal(longer.claim('15:59'), null);
    assert.ok(longer.claim('16:00'));

    const endless = await retrying(t, wakes, limitedLook());
    endless.paced('15:00');
    const said = await endless.reason('13:05');
    assert.deepEqual(said, words(endless.code, { cause: 'limit' }));
    assert.doesNotMatch(`${said.tech} ${said.plain}`, /\d:\d\d/);

    // After a failure of the computer, a limit that another job hit and that outlasts the pace is the time named.
    const other = await retrying(t, wakes);
    other.limited('13:04', '14:00');
    other.paced('13:45');
    assert.deepEqual(await other.reason('13:05'), words(other.code, { cause: 'machine', until: '14:00' }));
    assert.equal(other.claim('13:59'), null);
    assert.ok(other.claim('14:00'));
  }
});

test('a limit and a longer pace are both named, with nobody due and with somebody due', async (t) => {
  const w = await world(t, HALF_HOUR);
  w.answered('13:00');
  w.paced('15:00');
  w.limited('13:04', '13:45');
  const early = await w.reason('13:05');
  assert.deepEqual(early, words('loop_check_limit', { until: '13:45', pace: '15:00', notDue: true }));
  assert.equal(early.plain, "Running. The AI plan has reached its usage limit until 13:45. After that, the loop's pace holds the look back until 15:00.");
  assert.match(early.tech, /13:45.*pace until 15:00/);
  const due = await w.reason('13:35');
  assert.deepEqual(due, words('loop_check_limit', { until: '13:45', pace: '15:00' }));
  assert.equal(due.plain, "Running. It is time to look around, but the AI plan has reached its usage limit until 13:45. After that, the loop's pace holds the look back until 15:00.");
  assert.equal(w.claim('13:45'), null);
  assert.equal(w.claim('14:59'), null);
  assert.ok(w.claim('15:00'));
});

test('of two due people the one who may start first decides which limit and pace are named', async (t) => {
  const w = await world(t, { people: TWO });
  w.moveTo('security-auditor', 'v2', 'codex-cli', 'Codex');
  w.paced('15:00');
  w.limited('13:00', '13:45');
  w.limited('13:00', '14:00', 'v2');
  assert.deepEqual(await w.reason('13:05'), words('loop_check_limit', { until: '14:00' }));
  assert.equal(w.claim('13:59'), null);
  assert.ok(w.claim('14:00'));
});

test('a loop with no time for its next look says what it waits for, and until when the limit or the pace lets none start', async (t) => {
  for (const [held, hold] of [
    ['limit', (w: Awaited<ReturnType<typeof world>>) => w.limited('13:04', '15:00')],
    ['pace', (w) => w.paced('15:00')],
    // Of both, the one that ends later.
    ['pace', (w) => { w.limited('13:04', '13:45'); w.paced('15:00'); }],
    ['limit', (w) => { w.limited('13:04', '15:00'); w.paced('13:45'); }],
  ] as [string, (w: Awaited<ReturnType<typeof world>>) => void][]) {
    const w = await world(t);
    w.answered('13:00');
    hold(w);
    const said = await w.reason('13:05');
    assert.deepEqual(said, words('loop_check_waiting', { wakes: 'every_change', held, until: '15:00' }));
    assert.equal(said.plain, `Running. It looks around after the next change. No look starts before 15:00, because ${held === 'pace' ? "of the loop's pace" : 'the AI plan has reached its usage limit'}.`);
    assert.match(said.tech, /no look before 15:00/);
    // Once the holds are over, the line is the usual one.
    assert.deepEqual(await w.reason('15:00'), words('loop_check_waiting', { wakes: 'every_change' }));
    // Something to look at, merged while the loop was still held.
    w.clock.now = at('13:30');
    w.merge();
    assert.equal(w.claim('14:59'), null);
    assert.ok(w.claim('15:00'));
  }
});

test('a provider with a name of its own is named, and a limit without a known end adds nothing', async (t) => {
  const w = await world(t);
  w.answered('13:00');
  w.moveTo('polish-auditor', 'v2', 'openai-compat', 'Local model');
  w.limited('13:04', '15:00', 'v2');
  const said = await w.reason('13:05');
  assert.deepEqual(said, words('loop_check_waiting', { wakes: 'every_change', held: 'limit', provider: 'Local model', until: '15:00' }));
  assert.match(said.plain, /No look starts before 15:00, because Local model has reached its usage limit\.$/);

  const endless = await world(t);
  endless.answered('13:00');
  endless.limited('13:04');
  assert.deepEqual(await endless.reason('13:05'), words('loop_check_limit', { notDue: true }));
});

test('a look without an answer that has no time for the next one says until when none starts', async (t) => {
  const w = await world(t, { wakes: 'queue_low' });
  w.look('13:00', NO_DISK);
  for (let n = 10; n < 40; n++) {
    w.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, checks, stage_since, created_at, updated_at) VALUES (?,?,?,'T','ready',json_array(json_object('cmd','true','expect','exit0')),?,?,?)")
      .run(`r${n}`, w.project, n, at('13:00'), at('13:00'), at('13:00'));
  }
  assert.deepEqual(await w.reason('13:05'), words('loop_check_missed', { cause: 'machine', wakes: 'queue_low' }));
  w.paced('15:00');
  const said = await w.reason('13:05');
  assert.deepEqual(said, words('loop_check_missed', { cause: 'machine', wakes: 'queue_low', held: 'pace', until: '15:00' }));
  assert.match(said.plain, /It looks around when there is little left to build\. No look starts before 15:00, because of the loop's pace\.$/);
});

test('the limit that ended the look and the one that is on now are each named, when the person was moved', async (t) => {
  const w = await world(t, { wakes: 'queue_low' });
  w.moveTo('polish-auditor', 'v2', 'openai-compat', 'Local model');
  w.look('13:00', limitedLook('13:10'));
  for (let n = 10; n < 40; n++) {
    w.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, checks, stage_since, created_at, updated_at) VALUES (?,?,?,'T','ready',json_array(json_object('cmd','true','expect','exit0')),?,?,?)")
      .run(`r${n}`, w.project, n, at('13:00'), at('13:00'), at('13:00'));
  }
  w.db.prepare("UPDATE people SET provider_id='v1' WHERE provider_id='v2'").run();
  w.limited('13:12', '15:00');
  const said = await w.reason('13:15');
  assert.deepEqual(said, words('loop_check_missed', { cause: 'limit', provider: 'Local model', wakes: 'queue_low', held: 'limit', heldProvider: '', until: '15:00' }));
  assert.equal(said.plain, 'Running. The last look gave no answer, because Local model has reached its usage limit. It looks around when there is little left to build. No look starts before 15:00, because the AI plan has reached its usage limit.');
});

test('of two people neither hold is named while one of them is free, else the first to be free', async (t) => {
  const w = await world(t, { people: TWO });
  w.answered('13:00');
  w.answered('13:01');
  w.moveTo('security-auditor', 'v2', 'codex-cli', 'Codex');
  w.limited('13:04', '15:00');
  assert.deepEqual(await w.reason('13:05'), words('loop_check_waiting', { wakes: 'every_change' }));
  w.paced('14:00', 'v2');
  assert.deepEqual(await w.reason('13:05'), words('loop_check_waiting', { wakes: 'every_change', held: 'pace', until: '14:00' }));
});

test('the new params change both wordings, and without them every text is as before', () => {
  for (const code of ['loop_check_retry', 'loop_check_ask_retry'] as const) {
    assert.match(words(code, { cause: 'machine', pace: true }).plain, /The loop's pace holds the next try back for now\.$/);
  }
  assert.equal(words('loop_check_limit', { until: '13:45' }).plain, 'Running. It is time to look around, but the AI plan has reached its usage limit until 13:45.');
  assert.equal(words('loop_check_waiting', { wakes: 'every_change' }).tech, 'running · checking loop; looks when its wake rule is due · rule every_change');
  for (const said of [
    words('loop_check_waiting', { wakes: 'every_change', held: 'limit', provider: 'claude-code', until: '15:00' }),
    words('loop_check_missed', { cause: 'machine', held: 'pace', until: '15:00' }),
    words('loop_check_limit', { provider: 'codex-cli', until: '13:45', pace: '15:00' }),
    words('loop_check_retry', { cause: 'limit', provider: 'gemini-cli', pace: true, until: '15:00' }),
  ]) {
    assert.match(said.tech, /15:00/);
    assert.notEqual(said.tech, said.plain);
    assert.doesNotMatch(said.plain, CODES);
  }
});
