// A usage limit hit by the product manager's triage run belongs to the provider, so it holds that provider's builds and
// reviews too (docs/ARCHITECTURE.md section 5), and no other provider's.
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { LIMIT_FALLBACK_MS, providerHolds } from '../server/engine/hold.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const heldUntil = (db: DatabaseSync, machineId: string, kind: string | null, now: number) => providerHolds(db, machineId, now).find((h) => h.provider === kind)?.until;

const MIN = 60_000;
const RESET = T0 + 90 * MIN;
const limit = (resets_at?: number): FinishRequest => ({ result: { outcome: 'limit', limit: { window: 'five_hour', ...(resets_at === undefined ? {} : { resets_at }), tech: 'five_hour limit' }, detail: 'limit' } });

/** A ready task N-1 for a person on provider X, a second ready task N-3 for a person on provider Y, and a task N-2 in triage. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  addTask(s.db, 'N-3', 3, { files: ['three'] });
  for (const [kind, task] of [['claude-code', 'N-1'], ['codex-cli', 'N-3']] as const) {
    s.db.prepare('INSERT INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(`v-${kind}`, kind, kind, T0);
    s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES (?,'p1','engineer','Engineer',?)").run(`e-${kind}`, `v-${kind}`);
    s.db.prepare('UPDATE tasks SET assignee_person_id=? WHERE id=?').run(`e-${kind}`, task);
  }
  // The product manager works with claude-code (provider X).
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort) VALUES ('pm1','p1','pm','Product manager','v-claude-code','strong','high')").run();
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const wait = (id: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  /** Claims until the triage job comes up (builds of other tasks are put back by finishing them as env failures later). */
  const triage = () => {
    const jobs: ClaimedJob[] = [];
    for (let i = 0; i < 4; i++) { const j = claim(); if (!j) break; jobs.push(j); }
    const job = jobs.find((j) => j.payload.kind === 'role');
    assert.ok(job, 'the triage job was handed out');
    return { job, others: jobs.filter((j) => j !== job) };
  };
  const finish = (job: ClaimedJob, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  return { s, c, m, claim, wait, triage, finish };
}

test('a triage limit with a reset time holds its provider until then, and a ready task of that provider waits with the cause', (t) => {
  const w = world(); t.after(w.s.close);
  const { job } = w.triage();
  w.finish(job, limit(RESET));
  assert.equal(heldUntil(w.s.db, w.m.machine_id, 'claude-code', w.c.now), RESET);
  w.s.db.prepare("UPDATE jobs SET state='cancelled', ended_at=? WHERE kind!='role' AND state IN ('queued','running')").run(w.c.now);
  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-3'").run();
  w.s.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
  w.c.now = RESET - 1;
  const next = w.claim();
  assert.ok(!next || next.payload.task.id !== 'N-1', 'the held provider starts no build');
  assert.equal(w.wait('N-1').phase, 'waiting_limit');
  assert.equal(w.wait('N-1').cause_code, 'waiting_limit');
  assert.equal(w.wait('N-1').cause_plain, "Waiting for the AI plan's usage limit to reset at 11:30.");
  w.c.now = RESET;
  assert.equal(heldUntil(w.s.db, w.m.machine_id, 'claude-code', w.c.now), undefined);
  const ids = [w.claim(), w.claim()].map((j) => j?.payload.task.id);
  assert.ok(ids.includes('N-1'), 'claimed at the reset time');
});

test('a triage limit does not hold a task whose person uses another provider', (t) => {
  const w = world(); t.after(w.s.close);
  const { job, others } = w.triage();
  w.finish(job, limit(RESET));
  assert.equal(heldUntil(w.s.db, w.m.machine_id, 'codex-cli', w.c.now), undefined);
  // N-3 (provider Y) was handed out as a build despite the limit, or is still free to be.
  const y = others.find((j) => j.payload.task.id === 'N-3') ?? w.claim();
  assert.equal(y?.payload.task.id, 'N-3');
  assert.equal(y?.payload.kind, 'build');
  assert.equal(w.wait('N-3')?.phase, 'building', 'no wait is written for it');
});

test('a triage limit with no reset time holds its provider for 15 minutes', (t) => {
  const w = world(); t.after(w.s.close);
  const { job } = w.triage();
  const ended = w.c.now;
  w.finish(job, limit());
  assert.equal(heldUntil(w.s.db, w.m.machine_id, 'claude-code', ended), ended + LIMIT_FALLBACK_MS);
  assert.equal(LIMIT_FALLBACK_MS, 15 * MIN);
  assert.equal(heldUntil(w.s.db, w.m.machine_id, 'claude-code', ended + LIMIT_FALLBACK_MS), undefined);
});
