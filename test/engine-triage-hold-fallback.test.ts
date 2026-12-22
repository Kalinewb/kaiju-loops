// The wait after a triage run (server/engine/triage.ts, triageHold): a usage limit that gave no reset time waits the same
// 15 minutes the provider is held for (LIMIT_FALLBACK_MS of server/engine/hold.ts), so there is one number; a failure of
// the machine still waits 5 minutes (RETRY_AFTER_MS).
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { LIMIT_FALLBACK_MS, RETRY_AFTER_MS, providerHolds } from '../server/engine/hold.ts';
import { finishWork } from '../server/engine/report.ts';
import { nextTriageTask, triageHold } from '../server/engine/triage.ts';
import type { ClaimedJob, FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
process.env.TZ = 'UTC';

const heldUntil = (db: DatabaseSync, machineId: string, kind: string | null, now: number) => providerHolds(db, machineId, now).find((h) => h.provider === kind)?.until;

const MIN = 60_000;
const N2 = { id: 'N-2', project_id: 'p1' };
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const limit = (resets_at?: number): FinishRequest => ({ result: { outcome: 'limit', limit: { window: 'five_hour', ...(resets_at === undefined ? {} : { resets_at }), tech: 'five_hour limit' }, detail: 'limit' } });

/** A project with a ready task N-1 and a task N-2 in triage, whose product manager works with one provider. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','claude-code',?)").run(T0);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort) VALUES ('pm1','p1','pm','Product manager','v1','strong','high')").run();
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  /** Claims until the triage job comes up, and finishes it with the given report at the time of the clock. */
  const triage = (body: FinishRequest) => {
    let job: ClaimedJob | null = null;
    for (let i = 0; i < 4 && job?.payload.kind !== 'role'; i++) job = claim();
    assert.equal(job?.payload.kind, 'role', 'the triage job was handed out');
    finishWork(ctx, m.machine_id, job!.id, body);
    const row = one<{ state: string; ended_at: number }>(s.db, 'SELECT state, ended_at FROM jobs WHERE id=?', job!.id);
    assert.equal(row.ended_at, c.now);
    return row;
  };
  const wait = () => one<any>(s.db, "SELECT * FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  return { s, c, m, triage, wait };
}

test('a triage limit with no reset time holds the task for the provider\'s 15 minutes: held after 14, free at 15', (t) => {
  const w = world(); t.after(w.s.close);
  const { state, ended_at } = w.triage(limit());
  assert.equal(state, 'done');
  assert.equal(LIMIT_FALLBACK_MS, 15 * MIN);

  const hold = triageHold(w.s.db, N2, ended_at);
  assert.equal(hold?.until, ended_at + LIMIT_FALLBACK_MS);
  assert.equal(hold?.until, heldUntil(w.s.db, w.m.machine_id, 'claude-code', ended_at), 'the same time the provider is held until');
  assert.equal(hold?.phase.phase, 'waiting_limit');
  assert.equal(hold?.phase.cause?.code, 'waiting_limit');

  // Past the 5 minutes a failure of the machine waits, and one minute before the end: still held.
  assert.equal(triageHold(w.s.db, N2, ended_at + RETRY_AFTER_MS)?.until, ended_at + LIMIT_FALLBACK_MS);
  assert.equal(triageHold(w.s.db, N2, ended_at + 14 * MIN)?.until, ended_at + LIMIT_FALLBACK_MS);
  assert.equal(nextTriageTask(w.s.db, 'p1', ended_at + 14 * MIN), undefined);
  assert.equal(triageHold(w.s.db, N2, ended_at + 15 * MIN - 1)?.until, ended_at + LIMIT_FALLBACK_MS);
  // At 15 minutes: free.
  assert.equal(triageHold(w.s.db, N2, ended_at + 15 * MIN), undefined);
  assert.equal(nextTriageTask(w.s.db, 'p1', ended_at + 15 * MIN)?.id, 'N-2');

  // The wait the task shows has its cause in both wordings.
  const wait = w.wait();
  assert.equal(wait.phase, 'waiting_limit');
  assert.equal(wait.cause_code, 'waiting_limit');
  assert.ok(wait.cause_tech.length > 0 && wait.cause_plain.length > 0);
});

test('a triage limit with a reset time later than 15 minutes still holds until the reset time, and shows the limit wait with its cause', (t) => {
  const w = world(); t.after(w.s.close);
  const reset = w.c.now + 90 * MIN;
  const { ended_at } = w.triage(limit(reset));
  assert.ok(reset > ended_at + LIMIT_FALLBACK_MS);

  const hold = triageHold(w.s.db, N2, ended_at);
  assert.equal(hold?.until, reset);
  assert.deepEqual(hold?.phase, { phase: 'waiting_limit', cause: { code: 'waiting_limit', params: { window: 'five_hour', until: hhmm(reset) } } });
  assert.equal(triageHold(w.s.db, N2, ended_at + LIMIT_FALLBACK_MS)?.until, reset, 'still held when the 15 minutes are over');
  assert.equal(triageHold(w.s.db, N2, reset - 1)?.until, reset);
  assert.equal(triageHold(w.s.db, N2, reset), undefined);

  const wait = w.wait();
  assert.equal(wait.phase, 'waiting_limit');
  assert.equal(wait.cause_code, 'waiting_limit');
  assert.match(wait.cause_tech, new RegExp(hhmm(reset)));
  assert.match(wait.cause_plain, new RegExp(hhmm(reset)));
});

for (const [name, body, state] of [
  ['a triage run that ended with a failure of the machine (env_failed)', { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } }, 'done'],
  ['a triage job that failed', { error: 'The disk is full.' }, 'failed'],
] as [string, FinishRequest, string][]) {
  test(`${name} still holds the task for exactly 5 minutes, with the retry cause`, (t) => {
    const w = world(); t.after(w.s.close);
    const job = w.triage(body);
    assert.equal(job.state, state);
    assert.equal(RETRY_AFTER_MS, 5 * MIN);
    const until = job.ended_at + RETRY_AFTER_MS;

    const hold = triageHold(w.s.db, N2, job.ended_at);
    assert.equal(hold?.until, until);
    assert.deepEqual(hold?.phase, { phase: 'waiting_start', cause: { code: 'waiting_retry', params: { until: hhmm(until) } } });
    assert.equal(triageHold(w.s.db, N2, until - 1)?.until, until);
    assert.equal(triageHold(w.s.db, N2, until), undefined, 'free at 5 minutes, not at 15');
    assert.equal(nextTriageTask(w.s.db, 'p1', until)?.id, 'N-2');

    const wait = w.wait();
    assert.equal(wait.phase, 'waiting_start');
    assert.equal(wait.cause_code, 'waiting_retry');
    assert.ok(wait.cause_tech.length > 0 && wait.cause_plain.length > 0);
  });
}
