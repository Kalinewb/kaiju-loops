// A running checking loop that looks by itself says why its last look gave no answer and when it tries again, and one whose
// project has no machine says that. Driven through the real address, with the engine's claims on a fixed clock.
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

/** A Sunday. */
const at = (time: string) => Date.parse(`2026-12-20T${time}:00Z`);
const SLOTS = { free_engineer_slots: 2, free_test_slots: 0 };
const OK: FinishRequest = { result: { outcome: 'ok', answer: { findings_found: [] } } };
const NO_DISK: FinishRequest = { result: { outcome: 'env_failed', detail: 'no disk' } };
const limit = (resets?: string): FinishRequest =>
  ({ result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit', ...(resets ? { resets_at: at(resets) } : {}) } } });
const ONE = [{ template: 'polish-auditor', count: 1 }];
const TWO = [...ONE, { template: 'security-auditor', count: 1 }];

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
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, checks, stage_since, merged_at, created_at, updated_at) VALUES ('t1',?,1,'T','merged',json_array(json_object('cmd','true','expect','exit0')),?,?,?,?)")
    .run(project, c.now, c.now, c.now, c.now);
  s.db.prepare("INSERT INTO events (project_id, task_id, at, kind, actor_kind, text_code, text_tech, text_plain) VALUES (?,'t1',?,'merged','system','m','m','m')")
    .run(project, c.now);

  const ctx = makeCtx(s.db, c);
  /** The look claimed at `time`, or null. */
  const claim = (time: string) => {
    c.now = at(time);
    s.db.prepare('UPDATE machines SET last_seen_at=?').run(c.now);
    return claimWork(ctx, m.machine_id, SLOTS);
  };
  /** At `time`, claims the next look and ends it with `body`. */
  const look = (time: string, body: FinishRequest) => {
    const job = claim(time);
    assert.ok(job, `a look was expected at ${time}`);
    c.tick(1);
    finishWork(ctx, m.machine_id, job.id, body);
  };
  const stored = () => ['loops', 'people', 'jobs', 'tasks', 'phases', 'events', 'changes', 'limit_samples']
    .map((table) => all<Record<string, unknown>>(s.db, `SELECT * FROM ${table}`).map((row) => ({ ...row })));
  /** The loop's reason as listed at `time`; reading writes nothing. */
  const reason = async (time: string) => {
    c.now = at(time);
    s.db.prepare('UPDATE machines SET last_seen_at=?').run(c.now);
    const before = stored();
    const r = await s.call('GET', `/api/projects/${project}/loops`);
    assert.equal(r.status, 200);
    assert.deepEqual(stored(), before, 'reading a loop wrote something');
    return r.json.loops.find((l: ProjectLoopEntry) => l.id === loop).reason as ReturnType<typeof words>;
  };
  const ask = async () => assert.equal((await s.call('POST', `/api/project-loops/${loop}/ask`)).status, 200);
  const dropMachine = () => s.db.prepare('UPDATE projects SET machine_id=NULL WHERE id=?').run(project);
  return { claim, look, reason, ask, dropMachine };
}

test('after a usage limit a loop that looks on every change names the limit and the reset, and looks after it', async (t) => {
  const w = await world(t);
  w.look('13:00', limit('15:00'));
  const said = await w.reason('13:10');
  assert.deepEqual(said, words('loop_check_retry', { cause: 'limit', until: '15:00' }));
  assert.equal(said.plain, 'Running. It is time to look around, but the last try gave no answer, because the AI plan has reached its usage limit. It tries again at 15:00.');
  assert.equal(w.claim('14:59'), null);
  assert.ok(w.claim('15:00'));
});

test('after a failure of the computer the time is 30 minutes after the look was made', async (t) => {
  const w = await world(t);
  w.look('13:00', NO_DISK);
  const said = await w.reason('13:10');
  assert.deepEqual(said, words('loop_check_retry', { cause: 'machine', until: '13:30' }));
  assert.equal(said.plain, 'Running. It is time to look around, but the last try gave no answer, because something went wrong on the computer. It tries again at 13:30.');
  assert.equal(w.claim('13:29'), null);
  assert.ok(w.claim('13:30'));
});

test('a limit without a known reset names no time in either wording', async (t) => {
  const w = await world(t);
  w.look('13:00', limit());
  const said = await w.reason('13:05');
  assert.deepEqual(said, words('loop_check_retry', { cause: 'limit' }));
  assert.doesNotMatch(`${said.tech} ${said.plain}`, /\d:\d\d/);
  assert.match(said.plain, /It tries again later\.$/);
});

test('a daily loop that is not due again within the retry time still waits for its moment', async (t) => {
  const w = await world(t, { wakes: 'daily' });
  w.look('13:00', NO_DISK);
  assert.deepEqual(await w.reason('13:10'), words('loop_check_missed', { cause: 'machine', wakes: 'daily', next: '13:00 on Monday' }));
});

for (const wakes of ['every_minutes', 'queue_low']) {
  test(`${wakes}: a person who is due before the retry wait ends is not said to try at its end`, async (t) => {
    const w = await world(t, { wakes });
    w.look('13:00', NO_DISK);
    assert.deepEqual(await w.reason('13:05'), words('loop_check_missed', { cause: 'machine', wakes, next: '13:10' }));
    assert.equal(w.claim('13:09'), null);
    assert.ok(w.claim('13:10'));
  });
}

test('every 30 minutes: the person becomes due as the retry wait ends, so that time is named', async (t) => {
  const w = await world(t, { wakes: 'every_minutes', wakes_arg: 30 });
  w.look('13:00', NO_DISK);
  assert.deepEqual(await w.reason('13:05'), words('loop_check_retry', { cause: 'machine', until: '13:30' }));
  assert.equal(w.claim('13:29'), null);
  assert.ok(w.claim('13:30'));
});

test('after a look with an answer the loop waits for its moment again', async (t) => {
  const w = await world(t);
  w.look('13:00', NO_DISK);
  w.look('13:30', OK);
  assert.deepEqual(await w.reason('13:40'), words('loop_check_waiting', { wakes: 'every_change' }));
});

test('while one person is due and can start, no retry is named', async (t) => {
  const w = await world(t, { people: TWO });
  w.look('13:00', NO_DISK);
  assert.deepEqual(await w.reason('13:10'), words('loop_check_waiting'));
  assert.ok(w.claim('13:10'));
});

test('without a machine a scheduled loop and one with an open ask say so; one with no ask open says it looks when asked', async (t) => {
  const scheduled = await world(t);
  scheduled.look('13:00', NO_DISK);
  scheduled.dropMachine();
  assert.deepEqual(await scheduled.reason('13:10'), words('loop_check_no_machine'));
  assert.deepEqual(await scheduled.reason('14:00'), words('loop_check_no_machine'));

  const asked = await world(t, { wakes: 'on_ask' });
  asked.dropMachine();
  assert.deepEqual(await asked.reason('13:00'), words('loop_check_on_ask'));
  await asked.ask();
  assert.deepEqual(await asked.reason('13:00'), words('loop_check_no_machine'));
});

test('both codes have their two wordings, with and without params', () => {
  assert.equal(words('loop_check_retry').plain, 'Running. It is time to look around, but the last try gave no answer. It tries again later.');
  assert.equal(words('loop_check_retry', { cause: 'limit', provider: 'Local model', until: '15:00' }).plain,
    'Running. It is time to look around, but the last try gave no answer, because Local model has reached its usage limit. It tries again at 15:00.');
  assert.equal(words('loop_check_no_machine').plain,
    'Running, but no machine is chosen for this project, so nobody can look around. Choose one under "Runs on" on Loops.');
  for (const said of [words('loop_check_retry', { cause: 'machine', until: '13:30' }), words('loop_check_no_machine')]) {
    assert.notEqual(said.tech, said.plain);
    assert.doesNotMatch(said.plain, /loop_|_|env_failed|claude-code/);
  }
});
