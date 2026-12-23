// A usage limit that triage hit stays with the provider it was hit on: moving the product manager to another provider lets
// triage go on at once, and moving them back holds it again (docs/ARCHITECTURE.md section 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { RETRY_AFTER_MS } from '../server/engine/hold.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { nextTriageTask, triageHold } from '../server/engine/triage.ts';
import type { ClaimedJob, RoleJobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const RESET = T0 + 90 * MIN;
const N2 = { id: 'N-2', project_id: 'p1' };
const limit = (resets_at = RESET): RoleJobResult => ({ outcome: 'limit', limit: { window: 'five_hour', resets_at, tech: 'openai-compat said: limit' }, detail: 'limit' });

/**
 * A running loop with a task in triage (N-2; the ready task N-1 is merged), two OpenAI-compatible providers (pv-a, pv-b),
 * one of another kind (pv-c) and, unless `noPm` is set, a product manager on pv-a.
 */
function world(t: test.TestContext, o: { noPm?: boolean } = {}) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  for (const [id, kind, name] of [['pv-a', 'openai-compat', 'First'], ['pv-b', 'openai-compat', 'Second'], ['pv-c', 'claude-code', 'Claude Code']] as const) {
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)')
      .run(id, kind, name, kind === 'openai-compat' ? `http://127.0.0.1:1/${id}` : null, '[]', T0);
  }
  if (!o.noPm) s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('pm1','p1','pm','Product manager','pv-a')").run();
  c.tick(5000);
  const move = (providerId: string) => s.db.prepare("UPDATE people SET provider_id=? WHERE id='pm1'").run(providerId);
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 });
  const triage = () => {
    const job = claim();
    assert.equal(job?.payload.kind, 'role', 'the triage job was handed out');
    assert.equal(job!.payload.task.id, 'N-2');
    return job!;
  };
  const finish = (job: ClaimedJob, result: RoleJobResult) => finishWork(ctx, machineId, job.id, { result });
  /** The provider the job was handed out with: written to the stored job. */
  const providerOf = (job: ClaimedJob) => one<{ id: string | null }>(s.db, "SELECT json_extract(payload,'$.provider_id') AS id FROM jobs WHERE id=?", job.id).id;
  const wait = () => one<{ phase: string; cause_code: string; cause_tech: string; cause_plain: string } | undefined>(s.db,
    "SELECT phase, cause_code, cause_tech, cause_plain FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  /** No triage job is given just before `until`, the wait says the limit, and the job comes up at `until`. */
  const heldTill = (until: number) => {
    assert.equal(triageHold(s.db, N2, c.now)?.until, until);
    const from = c.now;
    c.now = until - 1;
    assert.equal(claim(), null);
    assert.equal(wait()?.cause_code, 'waiting_limit');
    assert.equal(nextTriageTask(s.db, 'p1', from), undefined);
    c.now = until;
    return triage();
  };
  return { s, c, ctx, machineId, move, claim, triage, finish, providerOf, wait, heldTill };
}

test('a triage limit holds its provider, and moving the product manager to another one starts triage at once', (t) => {
  const w = world(t);
  const first = w.triage();
  assert.equal(w.providerOf(first), 'pv-a');
  w.finish(first, limit());
  w.c.tick(MIN);
  assert.equal(w.claim(), null);
  assert.equal(w.wait()?.cause_code, 'waiting_limit');
  assert.match(w.wait()!.cause_plain, /First/, 'the wait names the provider, as the other limit waits do');
  w.move('pv-b');
  assert.equal(triageHold(w.s.db, N2, w.c.now), undefined);
  assert.equal(w.providerOf(w.triage()), 'pv-b');
  assert.equal(w.wait(), undefined, 'the limit wait is closed');
});

test('moving the product manager to a provider of another kind starts triage at once', (t) => {
  const w = world(t);
  w.finish(w.triage(), limit());
  w.move('pv-c');
  const job = w.triage();
  assert.equal(w.providerOf(job), 'pv-c');
  assert.equal(w.wait(), undefined);
});

test('moved back before the reset, the limit holds again until its time', (t) => {
  const w = world(t);
  w.finish(w.triage(), limit());
  w.move('pv-b');
  assert.equal(triageHold(w.s.db, N2, w.c.now), undefined);
  w.move('pv-a');
  assert.equal(w.providerOf(w.heldTill(RESET)), 'pv-a');
});

test('a limit still holds its provider after many newer limits of another one', (t) => {
  const w = world(t);
  w.finish(w.triage(), limit());
  w.move('pv-b');
  for (let i = 0; i < 6; i++) {
    const until = w.c.now + MIN;
    w.finish(w.triage(), limit(until));
    w.c.now = until;
  }
  w.move('pv-a');
  w.heldTill(RESET);
});

test('a limit with no known provider still holds the same kind', (t) => {
  const w = world(t);
  const job = w.triage();
  w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.person_id', '$.provider_id') WHERE id=?").run(job.id);
  w.finish(job, limit());
  w.move('pv-b');
  w.heldTill(RESET);
});

test('a job that only its model run ties to a provider is left behind with that provider', (t) => {
  const w = world(t);
  const job = w.triage();
  assert.equal(storeEvents(w.ctx, w.machineId, job.id, [{ id: crypto.randomUUID(), kind: 'model_run', data: {
    role: 'pm', provider_kind: 'openai-compat', model_id: 'm', effort: 'high', started_at: w.c.now, ended_at: w.c.now, cost_usd: null, cost_estimated: false,
    tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'limit',
  } }]), 1);
  w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.person_id', '$.provider_id') WHERE id=?").run(job.id);
  w.finish(job, limit());
  assert.equal(triageHold(w.s.db, N2, w.c.now)?.until, RESET);
  w.move('pv-b');
  assert.equal(triageHold(w.s.db, N2, w.c.now), undefined);
});

test('with no product manager a limit holds triage until the reset', (t) => {
  const w = world(t, { noPm: true });
  w.finish(w.triage(), limit());
  w.heldTill(RESET);
});

test('moved while the run is under way, a limit leaves the task waiting for the product manager', (t) => {
  const w = world(t);
  const job = w.triage();
  w.move('pv-b');
  w.finish(job, limit());
  const wait = w.wait();
  assert.equal(wait?.phase, 'waiting_start');
  assert.equal(wait?.cause_code, 'waiting_pm');
  assert.ok(wait!.cause_tech.length > 0 && wait!.cause_plain.length > 0);
  assert.equal(w.providerOf(w.triage()), 'pv-b');
});

test('after a failure of the machine the task rests 5 minutes, also when the product manager was moved', (t) => {
  const w = world(t);
  w.finish(w.triage(), { outcome: 'env_failed', detail: 'The disk is full.' });
  const until = w.c.now + RETRY_AFTER_MS;
  w.move('pv-b');
  w.c.now = until - 1;
  assert.equal(w.claim(), null);
  assert.equal(w.wait()?.cause_code, 'waiting_retry');
  w.c.now = until;
  w.triage();
});
