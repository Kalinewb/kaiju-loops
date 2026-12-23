// A new project starts with two loops: "Build", and "Look after", which stays off until the first release
// (docs/PRODUCT.md, "Confirmed by the owner later the same day").
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { loopsOf } from '../server/engine/project-loops.ts';
import { finishWork } from '../server/engine/report.ts';
import { giveTeamIfNone } from '../server/engine/team.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { loopFor } from '../shared/loop-work.ts';
import { words } from '../shared/words.ts';
import { T0, all, clock, joinMachine, makeCtx, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const WAITS = 'Off until the first release. Then it starts by itself and fixes what breaks. You can start it now.';
const STARTED = 'The first version is out, so the loop "Look after" started.';
const SETTINGS = JSON.stringify({ branches: ['deploy'], every: 0 });
const sha = (n: number) => `abc${n}`.padEnd(40, '0');

async function server(t: TestContext) {
  const c = clock(T0);
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=10, test_slots=5').run();

  const make = async (o: { stage?: string; name?: string } = {}) => {
    const r = await s.call('POST', '/api/projects', { name: o.name ?? 'Notch', repo_url: 'https://github.com/example/notch.git', machine_id: machine, stage: o.stage ?? 'prototype' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return { id: r.json.id as string, startChange: r.headers.get('x-change-id')! };
  };
  const finish = async (id: string) => {
    const r = await s.call('POST', `/api/projects/${id}/finish`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.headers.get('x-change-id');
  };
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const loops = async (id: string) => (await s.call('GET', `/api/projects/${id}/loops`)).json.loops as any[];
  const lookAfter = async (id: string) => (await loops(id)).find((l) => l.job === 'maintain');
  const maintainCount = (id: string) => one<{ n: number }>(s.db, "SELECT count(*) AS n FROM loops WHERE project_id=? AND job='maintain'", id).n;
  const stored = () => ({
    loops: all(s.db, 'SELECT * FROM loops ORDER BY id'), people: all(s.db, 'SELECT * FROM people ORDER BY id'), projects: all(s.db, 'SELECT * FROM projects ORDER BY id'),
  });
  /** A project that is set up, with Build running and release settings. */
  const released = async (o: { stage?: string } = {}) => {
    const p = await make(o);
    await finish(p.id);
    assert.equal((await s.call('POST', `/api/loops/${p.id}/start`)).status, 200);
    s.db.prepare('UPDATE projects SET deploy=? WHERE id=?').run(SETTINGS, p.id);
    return p.id;
  };
  let seq = 0;
  const task = (id: string, kind: string, stage: string, mergedSha: string | null = null) => {
    seq++;
    s.db.prepare(`INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, kind, checks, files, merged_at, merged_sha, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(`T-${seq}`, id, seq, `Task ${seq}`, stage, c.now, kind, JSON.stringify([{ cmd: 'test -f a', expect: 'exit0' }]), JSON.stringify([`f${seq}.ts`]),
        mergedSha ? c.now - 1 : null, mergedSha, c.now, c.now);
    return `T-${seq}`;
  };
  /** Merges a commit and runs the release step of it, which ends with this result. */
  const release = (id: string, commit: string, result: (commit: string) => object) => {
    c.tick(120_000);
    task(id, 'feature', 'merged', commit);
    const job = claimWork(ctx, machine, { free_engineer_slots: 0, free_test_slots: 1 })!;
    assert.equal(job?.payload.kind, 'deploy');
    ctx.seen.length = 0;
    finishWork(ctx, machine, job.id, { result: result(commit) as never });
  };
  return { ...s, c, ctx, machine, make, finish, undo, loops, lookAfter, maintainCount, stored, released, task, release };
}

const done = (state: object | null) => ({ outcome: 'done', state, outcomes: [] });
const LIVE = (commit: string) => done({ sha: commit, live: true });
const startedEvents = (s: { db: any }) => all<any>(s.db, "SELECT * FROM events WHERE text_code='loop_started_release'");

test('(1) the first finish makes Build and Look after, which waits for the first release', async (t) => {
  const s = await server(t);
  const p = await s.make();
  s.db.prepare("UPDATE loops SET goal='week', week_share=30 WHERE id=?").run(p.id);
  await s.finish(p.id);
  const list = await s.loops(p.id);
  assert.equal(list[0].name, 'Build');
  assert.equal(list[0].job, 'build');
  const after = list.filter((l) => l.name === 'Look after');
  assert.equal(after.length, 1);
  const l = after[0];
  assert.deepEqual([l.job, l.wakes, l.wakes_arg, l.state], ['maintain', 'always', null, 'stopped']);
  assert.deepEqual(l.limits, { goal: 'week', week_share: 30, engineers_max: 1, reserve_pct: 20 });
  assert.deepEqual(l.people.map((x: any) => [x.name, x.template, x.count, x.working]), [['Maintainer', 'engineer', 1, true]]);
  assert.deepEqual(l.reason, { code: 'loop_waits_release', tech: 'stopped: waits for the first release', plain: WAITS });

  // The answers about the Build loop do not count the other loop's person.
  const team = (await s.call('GET', `/api/projects/${p.id}/people`)).json.people as any[];
  assert.ok(!team.some((x) => x.name === 'Maintainer'));
  assert.equal(team.filter((x) => x.template === 'engineer').reduce((n, x) => n + x.count, 0), 3);
  assert.equal((await s.call('GET', '/api/loops')).json.loops[0].engineers_max, 3);
  const saved = await s.call('POST', `/api/projects/${p.id}/presets`, { name: 'Mine' });
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const preset = one<{ people: string }>(s.db, "SELECT people FROM presets WHERE name='Mine'");
  assert.equal(JSON.parse(preset.people).find((m: any) => m.template === 'engineer').count, 3);
  assert.equal((await s.call('PATCH', `/api/loops/${p.id}/settings`, { preset_id: 'release-push' })).status, 200);
  assert.deepEqual((await s.lookAfter(p.id)).people.map((x: any) => [x.name, x.count, x.working]), [['Maintainer', 1, true]]);
});

test('(2) a second finish, a finish after Undo and a finish after it was removed add none', async (t) => {
  const s = await server(t);
  const p = await s.make();
  const first = (await s.finish(p.id))!;
  await s.finish(p.id);
  assert.equal(s.maintainCount(p.id), 1);
  assert.equal((await s.undo(first)).status, 200);
  assert.equal(s.maintainCount(p.id), 1, 'Undo of the finish leaves it, as it leaves the team');
  await s.finish(p.id);
  assert.equal(s.maintainCount(p.id), 1);

  assert.equal((await s.call('DELETE', `/api/project-loops/${(await s.lookAfter(p.id)).id}`)).status, 200);
  await s.finish(p.id);
  assert.equal(s.maintainCount(p.id), 0);
  s.db.prepare("UPDATE projects SET setup_state='setting_up' WHERE id=?").run(p.id);
  await s.finish(p.id);
  assert.equal(s.maintainCount(p.id), 0, 'the team was there before this finish');
});

test('(3) a project that was set up before gets none from any route', async (t) => {
  const s = await server(t);
  // As an earlier version left it: set up, with its team and one loop.
  const p = await s.make();
  giveTeamIfNone(s.db, p.id);
  s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(p.id);
  // And one from before projects were given a team.
  const bare = await s.make({ name: 'Old' });
  s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(bare.id);

  await s.finish(p.id);
  await s.finish(bare.id);
  assert.equal((await s.call('PATCH', `/api/projects/${p.id}`, { name: 'Notch 2' })).status, 200);
  assert.equal((await s.call('PATCH', `/api/loops/${p.id}/settings`, { preset_id: 'maintenance-team' })).status, 200);
  assert.equal((await s.call('POST', `/api/loops/${p.id}/start`)).status, 200);
  await s.loops(p.id);
  assert.equal(s.maintainCount(p.id), 0);
  assert.equal(s.maintainCount(bare.id), 0);
});

test('(4) Undo of the start removes both loops and both teams, and is refused after a change to the Maintainer', async (t) => {
  const s = await server(t);
  const a = await s.make();
  assert.equal((await s.undo((await s.finish(a.id))!)).status, 200);
  assert.equal((await s.undo(a.startChange)).status, 200);
  assert.deepEqual(s.stored(), { loops: [], people: [], projects: [] });

  // With "Look after" removed first, the start can still be taken back.
  const b = await s.make();
  const bDone = (await s.finish(b.id))!;
  assert.equal((await s.call('DELETE', `/api/project-loops/${(await s.lookAfter(b.id)).id}`)).status, 200);
  assert.equal((await s.undo(bDone)).status, 200);
  assert.equal((await s.undo(b.startChange)).status, 200);
  assert.deepEqual(s.stored(), { loops: [], people: [], projects: [] });

  const changes: ((loop: any) => Promise<{ status: number }>)[] = [
    (l) => s.call('PATCH', `/api/people/${l.people[0].id}`, { name: 'Ada' }),
    (l) => s.call('PATCH', `/api/people/${l.people[0].id}`, { working: false }),
    (l) => s.call('PATCH', `/api/project-loops/${l.id}`, { people: [{ template: 'engineer', count: 2 }] }),
    (l) => s.call('PATCH', `/api/project-loops/${l.id}`, { people: [{ template: 'engineer', count: 1 }, { template: 'translator', count: 1 }] }),
  ];
  for (const change of changes) {
    const p = await s.make();
    assert.equal((await s.undo((await s.finish(p.id))!)).status, 200);
    assert.equal((await change(await s.lookAfter(p.id))).status, 200);
    const before = s.stored();
    const refused = await s.undo(p.startChange);
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.deepEqual(s.stored(), before);
  }
});

test('(5) starting Build starts only Build, and it takes fixes, repairs and features with its whole share', async (t) => {
  const s = await server(t);
  const p = await s.make();
  s.db.prepare("UPDATE loops SET goal='steady', week_share=50 WHERE id=?").run(p.id);
  await s.finish(p.id);
  assert.equal((await s.call('POST', `/api/loops/${p.id}/start`)).status, 200);
  const after = await s.lookAfter(p.id);
  assert.equal(after.state, 'stopped');
  assert.equal(after.reason.code, 'loop_waits_release');
  for (const kind of ['fix', 'repair', 'feature']) assert.equal(loopFor(kind, loopsOf(s.db, p.id))?.id, p.id, kind);

  // Half the week has passed: a share of 50 may have used 25, and 20 if a part were kept for the other loop.
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v','claude-code','Claude',?)").run(T0);
  s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (\'v\',\'week\',22,?,?)').run(T0 + 3.5 * 86_400_000, T0);
  // Past the gradual start, with room beside the lead's and the product manager's runs.
  s.db.prepare('UPDATE loops SET started_at=?, engineers_max=10 WHERE id=?').run(T0 - 86_400_000, p.id);
  const ids = ['fix', 'repair', 'feature'].map((kind) => s.task(p.id, kind, 'ready'));
  for (let i = 0; i < 20; i++) {
    if (!claimWork(s.ctx, s.machine, { free_engineer_slots: 1, free_test_slots: 1 })) break;
    s.c.tick();
  }
  const built = all<{ task_id: string; loop_id: string; loop: string | null }>(s.db,
    'SELECT a.task_id, a.loop_id, p.loop_id AS loop FROM attempts a JOIN people p ON p.id=a.person_id ORDER BY a.task_id');
  assert.deepEqual(built.map((a) => [a.task_id, a.loop_id, a.loop ?? p.id]), [...ids].sort().map((id) => [id, p.id, p.id]));
});

test('(6) a release that is live starts Look after once, with one event and one message', async (t) => {
  const s = await server(t);
  const id = await s.released();
  const state = async () => (await s.lookAfter(id)).state;
  s.release(id, sha(1), () => ({ outcome: 'not_run', detail: 'The repository could not be reached.' }));
  assert.equal(await state(), 'stopped', 'not run');
  s.release(id, sha(2), () => done({ sha: null, live: true }));
  assert.equal(await state(), 'stopped', 'nothing was released');
  s.release(id, sha(3), (commit) => done({ sha: commit, live: false }));
  assert.equal(await state(), 'stopped', 'not live yet');
  assert.equal(startedEvents(s).length, 0);

  s.release(id, sha(4), LIVE);
  const l = await s.lookAfter(id);
  assert.equal(l.state, 'running');
  assert.equal(l.reason.code, 'loop_running');
  assert.equal(one<{ started_at: number }>(s.db, 'SELECT started_at FROM loops WHERE id=?', l.id).started_at, s.c.now);
  const [event, ...more] = startedEvents(s);
  assert.equal(more.length, 0);
  assert.deepEqual([event.kind, event.project_id, event.task_id, event.text_plain], ['loop', id, null, STARTED]);
  assert.equal(event.text_tech, words('loop_started_release', { loopName: 'Look after' }).tech);
  assert.equal(s.ctx.seen.filter((m) => m.topic === 'loops').length, 1);
  assert.ok((await s.call('GET', '/api/now?since=0')).json.moves.some((m: any) => JSON.stringify(m).includes('The first version is out')));

  s.release(id, sha(5), LIVE);
  assert.equal(startedEvents(s).length, 1);
  assert.equal(s.ctx.seen.filter((m) => m.topic === 'loops').length, 0);
});

test('(7) after the owner started and paused it, a release does not start it', async (t) => {
  const s = await server(t);
  const id = await s.released();
  const l = await s.lookAfter(id);
  assert.equal((await s.call('POST', `/api/project-loops/${l.id}/start`)).status, 200);
  assert.equal((await s.call('POST', `/api/project-loops/${l.id}/stop`)).status, 200);
  s.release(id, sha(1), LIVE);
  assert.equal((await s.lookAfter(id)).state, 'stopped');
  assert.equal((await s.lookAfter(id)).reason.code, 'loop_stopped_owner');
  assert.equal(startedEvents(s).length, 0);
});

test('(8) a Maintained project is released already, so Look after is ready to start', async (t) => {
  const s = await server(t);
  const p = await s.make({ stage: 'maintained' });
  await s.finish(p.id);
  assert.deepEqual((await s.lookAfter(p.id)).reason, words('loop_stopped_ready'));
});

test('(9) sample projects have no Look after and are still removed whole', async (t) => {
  const s = await server(t);
  assert.equal((await s.call('POST', '/api/sample')).status, 201);
  assert.equal(one<{ n: number }>(s.db, "SELECT count(*) AS n FROM loops WHERE job='maintain'").n, 0);
  assert.equal(one<{ n: number }>(s.db, "SELECT count(*) AS n FROM people WHERE name='Maintainer'").n, 0);
  assert.equal((await s.call('DELETE', '/api/sample')).status, 200);
  assert.deepEqual(s.stored(), { loops: [], people: [], projects: [] });
});
