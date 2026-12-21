// One clock for every time a person reads: the server's local time of day, from shared/time-of-day.ts. The test runs
// the server in Tokyo (nine hours ahead of UTC, no summer time), where a time written in UTC is plainly wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { providerHolds } from '../server/engine/hold.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { triageHold } from '../server/engine/triage.ts';
import { next } from '../shared/flow.ts';
import type { FlowEvent, FlowTask } from '../shared/flow.ts';
import type { ClaimedJob, FinishRequest } from '../shared/runner-api.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { setup } from './helpers/server.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'Asia/Tokyo';

const MIN = 60_000;
const START = Date.UTC(2026, 0, 1, 3, 0); // 12:00 in Tokyo
const RESET = Date.UTC(2026, 0, 1, 5, 5); // 14:05 in Tokyo, 05:05 in UTC
const limit = (resets_at: number): FinishRequest => ({ result: { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at, tech: 'five_hour limit' }, detail: 'limit' } as any });

/** A running loop with one ready task, N-1, and a task N-2 in triage whose product manager has a provider. */
function world() {
  const s = setup(); const c = clock(START); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db, 'Laptop', START);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  return { s, c, ctx, m, claim };
}

test('timeOfDay is the server\'s local time, 24 hours, zero padded', () => {
  assert.equal(timeOfDay(Date.UTC(2026, 0, 1, 5, 5)), '14:05');
  assert.equal(timeOfDay(Date.UTC(2026, 0, 1, 15, 7)), '00:07');
});

test('a build that ended in a limit waits until the reset time on the local clock', () => {
  const task: FlowTask = { id: 'N-1', stage: 'building', attemptsCount: 1, solo: false };
  const event: FlowEvent = { type: 'build_done', result: { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: RESET, tech: 'x' } } };
  const t = next(task, { id: 'a1', n: 1 }, event, { projectStage: 'development', maxAttempts: 3 });
  assert.equal(t?.phase?.phase, 'waiting_limit');
  assert.equal(t?.phase?.cause?.params.until, '14:05');
});

test('a triage run that hit a limit, or failed, holds the task with the local time in its cause', () => {
  for (const [body, check] of [
    [{ result: { outcome: 'limit', limit: { window: 'five_hour', resets_at: RESET, tech: 'five_hour limit' }, detail: 'limit' } }, (hold: any) => assert.equal(hold.phase.cause.params.until, '14:05')],
    [{ error: 'The disk is full.' }, (hold: any) => assert.equal(hold.phase.cause.params.until, timeOfDay(hold.until))],
  ] as [FinishRequest, (hold: any) => void][]) {
    const w = world();
    try {
      addTask(w.s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
      w.s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','claude-code',?)").run(START);
      w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort) VALUES ('pm1','p1','pm','Product manager','v1','strong','high')").run();
      w.c.tick(5000);
      let job: ClaimedJob | null = null;
      for (let i = 0; i < 4 && job?.payload.kind !== 'role'; i++) job = w.claim();
      assert.equal(job?.payload.kind, 'role');
      finishWork(w.ctx, w.m.machine_id, job!.id, body);
      const ended = one<{ ended_at: number }>(w.s.db, 'SELECT ended_at FROM jobs WHERE id=?', job!.id).ended_at;
      const hold = triageHold(w.s.db, { id: 'N-2', project_id: 'p1' }, ended);
      assert.ok(hold);
      check(hold);
      if ('error' in body) assert.equal(hold.phase.cause?.code, 'waiting_retry');
    } finally { w.s.close(); }
  }
});

test('the hold a limit puts on a provider names the reset time on the local clock', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'build');
  finishWork(w.ctx, w.m.machine_id, job.id, limit(RESET));
  const holds = providerHolds(w.s.db, w.m.machine_id, w.c.now);
  assert.equal(holds.length, 1);
  assert.equal(holds[0].until, RESET);
  assert.equal(holds[0].phase.cause?.params.until, '14:05');
  assert.equal(one<any>(w.s.db, "SELECT cause_plain FROM phases WHERE task_id='N-1' AND ended_at IS NULL").cause_plain, "Waiting for the AI plan's usage limit to reset at 14:05.");
});

test('a lost lease says since when on the local clock', (t) => {
  const w = world(); t.after(w.s.close);
  assert.ok(w.claim());
  const seen = Date.UTC(2026, 0, 1, 5, 5);
  w.s.db.prepare('UPDATE machines SET last_seen_at=?').run(seen);
  w.c.tick(10 * MIN);
  expireLeases(w.ctx, START + 60 * MIN);
  const open = one<any>(w.s.db, 'SELECT * FROM phases WHERE phase=\'asleep\' AND ended_at IS NULL');
  assert.ok(open.cause_plain && open.cause_tech);
  assert.equal(timeOfDay(seen), '14:05');
  assert.match(open.cause_plain, /14:05/);
  assert.match(open.cause_tech, /14:05/);

});

test('no source file writes a time of day in UTC or by the locale', () => {
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { if (name !== 'node_modules') walk(path); continue; }
      if (!path.endsWith('.ts')) continue;
      readFileSync(path, 'utf8').split('\n').forEach((line, i) => {
        if (line.includes('toISOString().slice(11, 16)') || line.includes('toLocaleTimeString')) bad.push(`${path}:${i + 1}`);
      });
    }
  };
  walk('server'); walk('shared');
  assert.deepEqual(bad, [], 'use timeOfDay from shared/time-of-day.ts');
});
