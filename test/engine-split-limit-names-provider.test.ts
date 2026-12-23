// A split that hits a usage limit waits for the limit of the provider it ran on: an API provider is named, since it has no
// "AI plan", and a product manager who was moved off that provider while the split ran is not held by its limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { BuildPayload, ClaimedJob, JobResult, RolePayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const RESET = T0 + 90 * MIN; // 11:30
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };
const limit = (resets_at?: number): JobResult => ({ outcome: 'limit', files_changed: [], limit: { window: 'five_hour', ...(resets_at ? { resets_at } : {}), tech: 'said: limit' } });

/** A running loop with one task, N-1, and a product manager on the given provider: two API addresses and one Claude Code. */
function world(t: test.TestContext, providerId: 'pv-a' | 'pv-cl') {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine, { maxAttempts: 3, engineersMax: 3, files: ['server/*', 'web/*'] });
  for (const [id, kind, name, url] of [['pv-a', 'openai-compat', 'Acme', 'http://127.0.0.1:1111/v1'], ['pv-b', 'openai-compat', 'Other', 'http://127.0.0.1:2222/v1'], ['pv-cl', 'claude-code', 'Claude Code', null]] as const) {
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)').run(id, kind, name, url, '[]', T0);
  }
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, working) VALUES ('pm1','p1','pm','Product manager',?,1)").run(providerId);
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machine, job.id, { result });
  const wait = () => one<{ cause_code: string; cause_tech: string; cause_plain: string }>(s.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  const tries = () => ({
    attempts: all(s.db, 'SELECT * FROM attempts ORDER BY n'),
    count: one<{ attempts_count: number }>(s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count,
    questions: all(s.db, 'SELECT * FROM questions'),
  });
  // Three counted failures, then the split job is out.
  for (let i = 0; i < 3; i++) {
    const build = claim()!;
    assert.equal((build.payload as BuildPayload).task.id, 'N-1');
    finish(build, BUILD_OK);
    finish(claim()!, CHECKS_FAILED);
  }
  const split = claim()!;
  assert.equal((split.payload as RolePayload).role_name, 'split');
  return { s, c, claim, finish, wait, tries, split };
}

test('a limit on an API provider names it and the reset time', (t) => {
  const w = world(t, 'pv-a');
  w.finish(w.split, limit(RESET));
  const wait = w.wait();
  assert.equal(wait.cause_code, 'waiting_limit');
  assert.equal(wait.cause_plain, "Waiting for Acme's usage limit to reset at 11:30.");
  assert.doesNotMatch(wait.cause_plain, /AI plan/);
  assert.equal(wait.cause_tech, 'provider limit (five_hour) until 11:30 · provider Acme');
});

test('without a reset time it names the provider and no time', (t) => {
  const w = world(t, 'pv-a');
  w.finish(w.split, limit());
  const wait = w.wait();
  assert.equal(wait.cause_code, 'waiting_limit');
  assert.equal(wait.cause_plain, "Waiting for Acme's usage limit to reset.");
  assert.equal(wait.cause_tech, 'provider limit (five_hour) · provider Acme');
});

test('a command-line provider keeps the sentence about the AI plan', (t) => {
  const w = world(t, 'pv-cl');
  w.finish(w.split, limit(RESET));
  assert.equal(w.wait().cause_plain, "Waiting for the AI plan's usage limit to reset at 11:30.");
  assert.equal(w.wait().cause_tech, 'provider limit (five_hour) until 11:30');
});

test('a product manager moved while the split ran is not held by the old limit', (t) => {
  const w = world(t, 'pv-a');
  w.s.db.prepare("UPDATE people SET provider_id='pv-b' WHERE id='pm1'").run();
  w.finish(w.split, limit(RESET));
  const wait = w.wait();
  assert.equal(wait.cause_code, 'split_waiting');
  assert.ok(wait.cause_tech && wait.cause_plain);
  assert.notEqual(wait.cause_tech, wait.cause_plain);
  const next = w.claim()!;
  assert.equal((next.payload as RolePayload).role_name, 'split');
  assert.equal(one<{ id: string }>(w.s.db, "SELECT json_extract(payload,'$.provider_id') AS id FROM jobs WHERE id=?", next.id).id, 'pv-b');
});

test('without a move the split is given out again at the reset, not before', (t) => {
  const w = world(t, 'pv-a');
  w.finish(w.split, limit(RESET));
  assert.equal(w.claim(), null);
  w.c.now = RESET - 1;
  assert.equal(w.claim(), null);
  w.c.now = RESET;
  assert.equal((w.claim()!.payload as RolePayload).role_name, 'split');
});

test('a limit is no try: the attempts and the questions are unchanged', (t) => {
  const w = world(t, 'pv-a');
  const before = w.tries();
  w.finish(w.split, limit(RESET));
  assert.deepEqual(w.tries(), before);
  assert.equal(before.count, 3);
});
