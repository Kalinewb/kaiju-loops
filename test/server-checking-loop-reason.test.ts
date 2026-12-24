// What a running checking loop says about itself (server/routes/project-loops.ts): why nobody in it has looked yet, asked as
// the engine asks it before it hands out a look. Read through GET /api/projects/:project/loops, and checked against claimWork.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, makeCtx, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

// A fixed noon, so that no time named in a reason falls on the next day.
const NOW = Date.parse('2026-12-20T12:00:00Z');
const HOUR = 3_600_000;
process.env.TZ = 'UTC';

async function world(t: TestContext, o: { people?: { template: string; count: number }[] } = {}) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const m = joinMachine(s.db, 'Laptop', NOW);
  s.db.prepare('UPDATE machines SET engineer_slots=2, last_seen_at=?').run(NOW);
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: m.machine_id });
  assert.equal(made.status, 201);
  const project = made.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${project}/finish`)).status, 200);
  const added = await s.call('POST', `/api/projects/${project}/loops`, {
    name: 'Daily check', job: 'check', wakes: 'daily', people: o.people ?? [{ template: 'polish-auditor', count: 1 }],
  });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const loop = added.json.id as string;
  assert.equal((await s.call('POST', `/api/project-loops/${loop}/start`)).status, 200);

  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code','[]',?)").run(NOW);
  s.db.prepare("UPDATE people SET provider_id='v1' WHERE loop_id=?").run(loop);

  const stored = () => ['loops', 'people', 'jobs', 'tasks', 'phases', 'events', 'changes', 'limit_samples']
    .map((table) => all<Record<string, unknown>>(s.db, `SELECT * FROM ${table}`).map((row) => ({ ...row })));
  /** The loop's reason as listed, having written nothing, with both wordings and no word about engineers for the owner. */
  const reason = async (id = loop) => {
    const before = stored();
    const r = await s.call('GET', `/api/projects/${project}/loops`);
    assert.equal(r.status, 200);
    assert.deepEqual(stored(), before, 'reading a loop wrote something');
    const found = r.json.loops.find((l: { id: string }) => l.id === id).reason as { code: string; tech: string; plain: string };
    assert.ok(found.code && found.tech && found.plain);
    if (found.code.startsWith('loop_check_')) assert.doesNotMatch(found.plain, /engineer/i);
    return found;
  };
  /** A job of this project on the machine. */
  const job = (payload: Record<string, unknown>, state: string, result: unknown = null, endedAt: number | null = null) => {
    const id = createJob(s.db, { kind: 'role', projectId: project, machineId: m.machine_id, priority: 0, payload }, NOW - HOUR);
    s.db.prepare('UPDATE jobs SET state=?, result=?, ended_at=?, lease_until=? WHERE id=?')
      .run(state, result === null ? null : JSON.stringify(result), endedAt, state === 'leased' ? NOW + HOUR : null, id);
    return id;
  };
  const limited = (resetsAt: number | null) => job({ role_name: 'lead', role: { provider_kind: 'claude-code' }, provider_id: 'v1' }, 'done',
    { outcome: 'limit', limit: { resets_at: resetsAt, window: 'five_hour' } }, NOW - 60_000);
  const drop = (id: string) => s.db.prepare('DELETE FROM jobs WHERE id=?').run(id);
  /** Is a look handed to the machine now? Takes it back, so that nothing changes. */
  const looks = () => {
    const got = claimWork(makeCtx(s.db, { now: NOW, tick: () => NOW }), m.machine_id, { free_engineer_slots: 2, free_test_slots: 0 });
    if (got) drop(got.id);
    return (got?.payload as { role_name?: string } | undefined)?.role_name === 'look';
  };
  return { ...s, machine: m.machine_id, project, loop, reason, job, limited, drop, looks };
}

test('a running checking loop with nobody who can look around says so', async (t) => {
  const w = await world(t, { people: [] });
  assert.deepEqual(await w.reason(), words('loop_check_nobody'));
});

test('with someone due and nothing in the way it looks around when its moment comes, and so does one that just looked', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.reason(), words('loop_check_waiting'));
  assert.equal(w.looks(), true);
  const person = one<{ id: string }>(w.db, 'SELECT id FROM people WHERE loop_id=?', w.loop).id;
  w.job({ role_name: 'look', person_id: person }, 'done', { outcome: 'ok', found: 1 }, NOW - HOUR);
  w.limited(NOW + HOUR);
  assert.deepEqual(await w.reason(), words('loop_check_waiting', { wakes: 'daily', next: '11:00 on Monday' }), 'nobody is due, so no wait is named');
});

test('an open look-around of the project is named, until it ends', async (t) => {
  const w = await world(t);
  const open = w.job({ role_name: 'look', person_id: 'someone-else' }, 'leased');
  assert.deepEqual(await w.reason(), words('loop_check_open'));
  assert.equal(w.looks(), false);
  w.drop(open);
  assert.equal((await w.reason()).code, 'loop_check_waiting');
});

test('a usage limit is named with its end, when that is known', async (t) => {
  const w = await world(t);
  const known = w.limited(NOW + 2 * HOUR);
  const said = await w.reason();
  assert.equal(said.code, 'loop_check_limit');
  assert.match(said.plain, /usage limit until 14:00\.$/);
  assert.equal(w.looks(), false);
  w.drop(known);
  w.limited(null);
  assert.deepEqual(await w.reason(), words('loop_check_limit'));
  w.db.prepare('DELETE FROM jobs').run();
  assert.equal((await w.reason()).code, 'loop_check_waiting');
});

test('the pace of the loop is named, until the figures allow a look again', async (t) => {
  const w = await world(t);
  w.db.prepare("INSERT INTO limit_samples (provider_id, \"window\", used_pct, resets_at, at) VALUES ('v1','week',80,?,?)").run(NOW + 3 * 24 * HOUR, NOW);
  const said = await w.reason();
  assert.equal(said.code, 'loop_check_pace');
  assert.match(said.plain, /pace/);
  assert.equal(w.looks(), false);
  w.db.prepare('DELETE FROM limit_samples').run();
  assert.equal((await w.reason()).code, 'loop_check_waiting');
});

test('a computer with no free place is named, until a place is free', async (t) => {
  const w = await world(t);
  w.db.prepare('UPDATE machines SET engineer_slots=1').run();
  const other = w.job({ role_name: 'lead' }, 'leased');
  assert.deepEqual(await w.reason(), words('loop_check_full'));
  assert.equal(w.looks(), false);
  w.drop(other);
  assert.equal((await w.reason()).code, 'loop_check_waiting');
});

test('with several people due, a wait is named only when none of them could start', async (t) => {
  const w = await world(t, { people: [{ template: 'polish-auditor', count: 1 }, { template: 'feature-designer', count: 1 }] });
  w.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v2','codex-cli','Codex','[]',?)").run(NOW);
  const ids = all<{ id: string }>(w.db, 'SELECT id FROM people WHERE loop_id=? ORDER BY sort, rowid', w.loop).map((p) => p.id);
  assert.equal(ids.length, 2);
  w.db.prepare("UPDATE people SET provider_id='v2' WHERE id=?").run(ids[1]!);
  w.limited(NOW + HOUR);
  assert.equal((await w.reason()).code, 'loop_check_waiting');
  assert.equal(w.looks(), true);
  w.db.prepare("UPDATE people SET provider_id='v1' WHERE id=?").run(ids[1]!);
  assert.equal((await w.reason()).code, 'loop_check_limit');
});

test('a stopped checking loop and a running loop that maintains answer as before', async (t) => {
  const w = await world(t);
  const care = await w.call('POST', `/api/projects/${w.project}/loops`, { name: 'Care', job: 'maintain' });
  assert.equal((await w.call('POST', `/api/project-loops/${care.json.id}/start`)).status, 200);
  assert.deepEqual(await w.reason(care.json.id), words('loop_running', { max: 2 }));
  assert.equal((await w.call('POST', `/api/project-loops/${w.loop}/stop`)).status, 200);
  assert.deepEqual(await w.reason(), words('loop_stopped_owner'));
});

test('a checking loop whose computer is away keeps those words', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE machines SET state='asleep'").run();
  assert.equal((await w.reason()).code, 'loop_machine_away');
});
