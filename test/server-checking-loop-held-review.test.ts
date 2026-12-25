// A queued review that is held takes no engineer, so a running checking loop does not say that the computer is busy
// because of it (heldReviews, server/engine/claim.ts). Read through GET /api/projects/:project/loops, and checked against
// claimWork.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { words } from '../shared/words.ts';
import { joinMachine, makeCtx } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

// A fixed noon, so that no time named in a reason falls on the next day.
const NOW = Date.parse('2026-12-20T12:00:00Z');
const HOUR = 3_600_000;
process.env.TZ = 'UTC';

test('a held review does not make a checking loop say every engineer is busy', async (t) => {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const m = joinMachine(s.db, 'Laptop', NOW);
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: m.machine_id });
  assert.equal(made.status, 201);
  const project = made.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${project}/finish`)).status, 200);
  const added = await s.call('POST', `/api/projects/${project}/loops`, {
    name: 'Daily check', job: 'check', wakes: 'daily', people: [{ template: 'polish-auditor', count: 1 }],
  });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const loop = added.json.id as string;
  assert.equal((await s.call('POST', `/api/project-loops/${loop}/start`)).status, 200);

  const provider = s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES (?,?,?,'[]',?)");
  provider.run('v1', 'claude-code', 'Claude Code', NOW);
  provider.run('v2', 'codex-cli', 'Codex', NOW);
  s.db.prepare("UPDATE people SET provider_id='v1' WHERE loop_id=?").run(loop);
  s.db.prepare('UPDATE machines SET engineer_slots=1, last_seen_at=?').run(NOW);

  // A change that waits for its review by the second provider.
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, checks, stage_since, created_at, updated_at) VALUES ('t1',?,1,'T','review',json_array(json_object('cmd','true','expect','exit0')),?,?,?)")
    .run(project, NOW - HOUR, NOW - HOUR, NOW - HOUR);
  createJob(s.db, {
    kind: 'review', projectId: project, taskId: 't1', machineId: m.machine_id,
    payload: { role_name: 'reviewer', role: { provider_kind: 'codex-cli' } },
  }, NOW - HOUR);

  const reason = async () => {
    const r = await s.call('GET', `/api/projects/${project}/loops`);
    assert.equal(r.status, 200);
    return r.json.loops.find((l: { id: string }) => l.id === loop).reason;
  };

  // The review can start, so it takes the only engineer.
  assert.deepEqual(await reason(), words('loop_check_full'));

  const limit = createJob(s.db, {
    kind: 'role', projectId: project, machineId: m.machine_id,
    payload: { role_name: 'lead', role: { provider_kind: 'codex-cli' }, provider_id: 'v2' },
  }, NOW - HOUR);
  s.db.prepare("UPDATE jobs SET state='done', result=?, ended_at=? WHERE id=?")
    .run(JSON.stringify({ outcome: 'limit', limit: { resets_at: NOW + HOUR, window: 'five_hour' } }), NOW - 60_000, limit);
  assert.deepEqual(await reason(), words('loop_check_waiting'));
  const got = claimWork(makeCtx(s.db, { now: NOW, tick: () => NOW }), m.machine_id, { free_engineer_slots: 1, free_test_slots: 0 });
  assert.equal((got?.payload as { role_name?: string } | undefined)?.role_name, 'look');
  // Takes the look back, so that only the limit changes next.
  s.db.prepare('DELETE FROM jobs WHERE id=?').run(got!.id);

  s.db.prepare('DELETE FROM jobs WHERE id=?').run(limit);
  assert.deepEqual(await reason(), words('loop_check_full'));
});
