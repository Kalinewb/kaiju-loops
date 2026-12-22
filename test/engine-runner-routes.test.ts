import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { setup } from './helpers/server.ts';
import { all, one, seedProject } from './helpers/engine.ts';

type S = ReturnType<typeof setup>;
const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const uuid = () => crypto.randomUUID();

async function joinOverHttp(s: S, name = 'Laptop') {
  const { code } = createJoinCode(s.db);
  const r = await s.raw('/api/runner/join', { method: 'POST', body: { code, name, cores: 4 } });
  const j = await s.read(r);
  assert.equal(j.status, 201, JSON.stringify(j.json));
  return { token: j.json.token as string, machineId: j.json.machine_id as string, code };
}
async function withJob(s: S) {
  const m = await joinOverHttp(s);
  seedProject(s.db, m.machineId);
  const claimed = await s.withToken(m.token, 'POST', '/api/runner/claim', SLOTS);
  assert.equal(claimed.status, 200); assert.ok(claimed.json.job, 'a job was claimed');
  return { ...m, job: claimed.json.job };
}

test('join: a code is traded for a machine token, once, with no login', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await joinOverHttp(s, '  Studio  ');
  assert.match(m.token, /^vmr_/);
  assert.equal(one<any>(s.db, 'SELECT name FROM machines').name, 'Studio');
  const again = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: m.code, name: 'Copy' } }));
  assert.equal(again.status, 401); assert.match(again.json.error, /join code/);
  assert.equal(all(s.db, 'SELECT 1 FROM machines').length, 1, 'no second machine');
  assert.equal((await s.withToken(m.token, 'POST', '/api/runner/hello', { providers: [], in_flight: [] })).status, 200, 'the token works');
});

test('join: an expired code is refused, a bad body is refused, and guessing is slowed down', async (t) => {
  const s = setup(); t.after(s.close);
  const old = createJoinCode(s.db, Date.now() - 11 * 60_000).code;
  assert.equal((await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: old, name: 'x' } }))).status, 401);
  assert.equal((await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { name: 'x' } }))).status, 400);
  assert.equal((await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: 'vmj_whatever', name: '' } }))).status, 400);
  for (let i = 0; i < 4; i++) assert.equal((await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: `vmj_wrong${i}xxxxxx`, name: 'x' } }))).status, 401);
  const locked = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db).code, name: 'x' } }));
  assert.equal(locked.status, 429, 'five wrong codes lock the address, even for a good one');
});

test('join: not over plain http from outside the home network', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db).code, name: 'x' }, headers: { 'x-forwarded-for': '8.8.8.8' } }));
  assert.equal(r.status, 403); assert.match(r.json.error, /HTTPS/);
  const ok = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db).code, name: 'x' }, headers: { 'x-forwarded-for': '8.8.8.8', 'x-forwarded-proto': 'https' } }));
  assert.equal(ok.status, 201);
});

test('the other runner routes need a machine token: no login, no person\'s token, no token at all', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const owner = await s.call('POST', '/api/runner/hello', { providers: [], in_flight: [] });
  assert.equal(owner.status, 403);
  const none = await s.read(await s.raw('/api/runner/claim', { method: 'POST', body: SLOTS }));
  assert.equal(none.status, 401);
  for (const scope of ['read', 'operate', 'full']) {
    const token = await s.makeToken(scope);
    for (const [method, path] of [['POST', '/api/runner/hello'], ['POST', '/api/runner/heartbeat'], ['POST', '/api/runner/claim'], ['POST', '/api/runner/worktrees'], ['POST', '/api/runner/jobs/j1/events'], ['PUT', '/api/runner/jobs/j1/log'], ['POST', '/api/runner/jobs/j1/finish']]) {
      assert.equal((await s.withToken(token, method, path, {})).status, 403, `${scope} ${method} ${path}`);
    }
  }
});

test('hello, heartbeat and claim answer the machine\'s own business only', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await joinOverHttp(s);
  const seen: unknown[] = []; s.hub.subscribe((e) => seen.push(e.message));
  const hello = await s.withToken(m.token, 'POST', '/api/runner/hello', { version: '1', os: 'linux', cores: 8, mem_mb: 1000, providers: [{ kind: 'fake', ok: true, tech: 't', plain: 'p' }], in_flight: [] });
  assert.equal(hello.status, 200); assert.equal(hello.json.machine_id, m.machineId); assert.equal(hello.json.heartbeat_s, 15); assert.equal(hello.json.lease_s, 120);
  assert.equal(one<any>(s.db, 'SELECT state FROM machines').state, 'ready');
  assert.ok(seen.some((x: any) => x.topic === 'machines'), 'the screens are told the machine came up');
  assert.deepEqual((await s.withToken(m.token, 'POST', '/api/runner/heartbeat', { running: [] })).json, { commands: [] });
  assert.equal((await s.withToken(m.token, 'POST', '/api/runner/heartbeat', { running: ['../x'] })).status, 400);
  assert.deepEqual((await s.withToken(m.token, 'POST', '/api/runner/worktrees', { kept: [] })).json, { discard: [] });
  assert.equal((await s.withToken(m.token, 'POST', '/api/runner/worktrees', {})).status, 400);
  assert.deepEqual((await s.withToken(m.token, 'POST', '/api/runner/claim', SLOTS)).json, { job: null });
  assert.equal((await s.withToken(m.token, 'POST', '/api/runner/claim', { free_engineer_slots: 'lots' })).status, 400);
});

test('claim hands out a leased job with the task, the project and the branch, and nothing secret', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const p = m.job.payload;
  assert.equal(p.kind, 'build'); assert.equal(p.attempt.branch, 'loop/N-1-a1'); assert.equal(p.project.key, 'N'); assert.equal(p.task.id, 'N-1'); assert.deepEqual(p.task.checks, [{ cmd: 'test -f built.txt', expect: 'exit0' }]);
  assert.ok(m.job.lease_until > Date.now());
  assert.doesNotMatch(JSON.stringify(m.job), /vmr_|vmt_|vmj_|password|secret/i);
  assert.equal((await s.withToken(m.token, 'POST', '/api/runner/claim', SLOTS)).json.job, null, 'its one engineer is busy');
});

test('events: each has its own id, so sending them again changes nothing', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const run = { id: uuid(), kind: 'model_run', data: { role: 'build', provider_kind: null, model_id: 'fake-standard', effort: 'medium', started_at: 1000, ended_at: 2000, cost_usd: 0.25, cost_estimated: false, tokens_in: 100, tokens_out: 50, tokens_cache: 5, state: 'ok' } };
  const check = { id: uuid(), kind: 'check_run', data: { layer: 'own', cmd: 'npm test', tree_sha: 'abc1234', exit: 0, ok: true, cached: false, flaky: false, queued_ms: null, duration_ms: 4200 } };
  const url = `/api/runner/jobs/${m.job.id}/events`;
  const first = await s.withToken(m.token, 'POST', url, { events: [run, check, { id: uuid(), kind: 'progress', data: { text: 'still working' } }] });
  assert.equal(first.status, 200); assert.equal(first.json.stored, 2);
  const replay = await s.withToken(m.token, 'POST', url, { events: [run, check] });
  assert.equal(replay.status, 200); assert.equal(replay.json.stored, 0);
  const mr = all<any>(s.db, 'SELECT * FROM model_runs');
  assert.equal(mr.length, 1); assert.equal(mr[0].cost_usd, 0.25); assert.equal(mr[0].tokens_in, 100); assert.equal(mr[0].tokens_out, 50); assert.equal(mr[0].role, 'build'); assert.equal(mr[0].project_id, 'p1'); assert.equal(mr[0].task_id, 'N-1');
  assert.equal(mr[0].job_id, m.job.id); assert.ok(mr[0].attempt_id);
  assert.equal(all(s.db, 'SELECT 1 FROM check_runs').length, 1);
});

test('events: a wrong event refuses the whole batch and stores nothing; another machine\'s job is not there', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const good = { id: uuid(), kind: 'check_run', data: { layer: 'own', cmd: 'x', tree_sha: null, exit: 0, ok: true, duration_ms: 1 } };
  for (const bad of [{ id: 'no spaces allowed', kind: 'progress', data: { text: 'x' } }, { id: uuid(), kind: 'mystery', data: {} }, { id: uuid(), kind: 'model_run', data: { role: 'build' } }, { kind: 'progress', data: { text: 'x' } }]) {
    assert.equal((await s.withToken(m.token, 'POST', `/api/runner/jobs/${m.job.id}/events`, { events: [good, bad] })).status, 400);
  }
  assert.equal(all(s.db, 'SELECT 1 FROM check_runs').length, 0);
  assert.equal((await s.withToken(m.token, 'POST', `/api/runner/jobs/${m.job.id}/events`, { events: 'x' })).status, 400);
  const other = await joinOverHttp(s, 'Other');
  const foreign = await s.withToken(other.token, 'POST', `/api/runner/jobs/${m.job.id}/events`, { events: [good] });
  assert.equal(foreign.status, 404);
  assert.equal((await s.withToken(m.token, 'POST', '/api/runner/jobs/nope/events', { events: [good] })).status, 404);
  assert.equal((await s.withToken(m.token, 'POST', '/api/runner/jobs/..%2Fetc/events', { events: [good] })).status, 404);
});

test('log: text is appended at its offset under data/logs/<job>/, a replay changes nothing, a gap is refused with the size', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const put = async (offset: number, text: string, token = m.token) => s.read(await s.app.request(`/api/runner/jobs/${m.job.id}/log?offset=${offset}`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '192.168.1.5', 'content-type': 'text/plain' }, body: text }));
  assert.deepEqual((await put(0, 'hello ')).json, { ok: true, size: 6 });
  assert.deepEqual((await put(6, 'world\n')).json, { ok: true, size: 12 });
  assert.deepEqual((await put(0, 'hello ')).json, { ok: true, size: 12 }, 'a replay of the first piece');
  assert.deepEqual((await put(6, 'world\nmore')).json, { ok: true, size: 16 }, 'an overlapping replay adds only what is new');
  const gap = await put(40, 'x');
  assert.equal(gap.status, 409); assert.equal(gap.json.size, 16);
  assert.equal((await put(-1, 'x')).status, 400);
  const file = join(s.dir, 'logs', m.job.id, 'job.log');
  assert.ok(existsSync(file)); assert.equal(readFileSync(file, 'utf8'), 'hello world\nmore');
  const other = await joinOverHttp(s, 'Other');
  assert.equal((await put(0, 'x', other.token)).status, 404);
});

test('finish: a result moves the task on; a second finish is ignored; a wrong result is refused and the job stays open', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const url = `/api/runner/jobs/${m.job.id}/finish`;
  const wrong = await s.withToken(m.token, 'POST', url, { result: { outcome: 'ok', files_changed: [] } });
  assert.equal(wrong.status, 400); assert.match(wrong.json.tech, /commit/); assert.match(wrong.json.error, /Nothing was changed\.$/);
  assert.equal(one<any>(s.db, 'SELECT state FROM jobs WHERE id=?', m.job.id).state, 'leased');
  const ok = await s.withToken(m.token, 'POST', url, { result: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['a'] } });
  assert.deepEqual(ok.json, { ok: true, ignored: false });
  assert.equal(one<any>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'tests');
  const second = await s.withToken(m.token, 'POST', url, { result: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['a'] } });
  assert.deepEqual(second.json, { ok: true, ignored: true });
  assert.equal(all(s.db, "SELECT 1 FROM jobs WHERE kind='checks'").length, 1);
  const other = await joinOverHttp(s, 'Other');
  assert.equal((await s.withToken(other.token, 'POST', url, { result: { outcome: 'passed' } })).status, 404);
});

test('finish: a result of the wrong kind for the job is refused', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const r = await s.withToken(m.token, 'POST', `/api/runner/jobs/${m.job.id}/finish`, { result: { outcome: 'passed' } });
  assert.equal(r.status, 400);
  assert.equal((await s.withToken(m.token, 'POST', `/api/runner/jobs/${m.job.id}/finish`, {})).status, 400);
});

test('an unknown address under /api/runner is not found', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await joinOverHttp(s);
  assert.equal((await s.withToken(m.token, 'GET', '/api/runner/nothing')).status, 404);
});
