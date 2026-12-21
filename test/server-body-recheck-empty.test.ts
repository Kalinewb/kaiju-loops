// The re-check after a request's body (see server-body-recheck.test.ts) also covers the writes that have no JSON body to
// read: the three routes whose body may be left out (Top, Shape it, a new project) and a runner's log piece. A caller
// that is revoked or logged out while the request is still arriving gets nothing from them (401), and a caller that is
// not revoked still gets its change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';

type Server = ReturnType<typeof setup>;

const BAD_TOKEN = 'This access token is not valid. It may have been revoked or mistyped. Make a new one in the app.';
const LOG_IN = 'Please log in.';
const settle = () => new Promise((r) => setTimeout(r, 50)); // lets the server reach the point where it waits for the body

/** A request whose body is held back: the server has the headers and waits for the rest. `finish()` sends the body (none, if empty). */
function held(s: Server, method: string, path: string, headers: Record<string, string>, body: string) {
  let send!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      send = () => { if (body) controller.enqueue(new TextEncoder().encode(body)); controller.close(); };
    },
  });
  const answer: Promise<Reply> = Promise.resolve(s.app.request(path, {
    method,
    headers: { 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http', ...headers },
    body: stream,
    duplex: 'half',
  } as RequestInit)).then(s.read);
  return { finish: async () => { await settle(); send(); return answer; } };
}

const asToken = (token: string) => ({ authorization: `Bearer ${token}` });
const undoLines = (s: Server) => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
const count = (s: Server, table: string) => one<{ n: number }>(s.db, `SELECT count(*) AS n FROM ${table}`).n;

/** The three routes with no body: what to seed, and how to see whether they changed anything. */
const routes = [
  {
    name: 'POST /api/tasks/:id/top',
    path: '/api/tasks/N-1/top',
    seed: (s: Server) => { seedProject(s.db, joinMachine(s.db).machine_id); },
    state: (s: Server) => one<{ queue_pin: number }>(s.db, "SELECT queue_pin FROM tasks WHERE id='N-1'").queue_pin,
    unchanged: 0, changed: 1,
  },
  {
    name: 'POST /api/ideas/:id/shape',
    path: '/api/ideas/i1/shape',
    seed: (s: Server) => {
      seedProject(s.db, joinMachine(s.db).machine_id);
      s.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Team presets',1)").run();
    },
    state: (s: Server) => `${one<{ state: string }>(s.db, "SELECT state FROM ideas WHERE id='i1'").state}, ${count(s, 'tasks')} tasks`,
    unchanged: 'new, 1 tasks', changed: 'shaping, 2 tasks',
  },
  {
    name: 'POST /api/projects',
    path: '/api/projects',
    seed: (_s: Server) => {},
    state: (s: Server) => count(s, 'projects'),
    unchanged: 0, changed: 1,
  },
];

for (const r of routes) {
  test(`${r.name} with no body: a full token revoked while the request arrives changes nothing`, async (t) => {
    const s = setup(); t.after(s.close);
    await s.login();
    r.seed(s);
    const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'full' })).json.token as string;
    const id = (await s.call('GET', '/api/tokens')).json.find((x: any) => x.name === 'victim').id as string;
    assert.equal(await r.state(s), r.unchanged);
    const lines = undoLines(s);
    const post = held(s, 'POST', r.path, asToken(victim), '');
    await settle();
    assert.equal((await s.call('DELETE', `/api/tokens/${id}`)).status, 200);
    const answer = await post.finish();
    assert.equal(answer.status, 401);
    assert.equal(answer.json.error, BAD_TOKEN);
    assert.equal(await r.state(s), r.unchanged);
    assert.equal(undoLines(s), lines);
  });

  test(`${r.name} with no body: a browser login that logs out while the request arrives changes nothing`, async (t) => {
    const s = setup(); t.after(s.close);
    const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
    r.seed(s);
    const lines = undoLines(s);
    const post = held(s, 'POST', r.path, { cookie }, '');
    await settle();
    assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
    const answer = await post.finish();
    assert.equal(answer.status, 401);
    assert.equal(answer.json.error, LOG_IN);
    await s.login();
    assert.equal(await r.state(s), r.unchanged);
    assert.equal(undoLines(s), lines);
  });

  test(`${r.name} with no body: a caller that is not revoked still gets its change`, async (t) => {
    const s = setup(); t.after(s.close);
    const full = await s.makeToken('full');
    r.seed(s);
    const lines = undoLines(s);
    const answer = await held(s, 'POST', r.path, asToken(full), '').finish();
    assert.ok(answer.status === 200 || answer.status === 201, JSON.stringify(answer.json));
    assert.equal(await r.state(s), r.changed);
    assert.equal(undoLines(s), lines + 1);
  });

  test(`${r.name} with no body: a browser login that is still valid still gets its change`, async (t) => {
    const s = setup(); t.after(s.close);
    const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
    r.seed(s);
    const lines = undoLines(s);
    const answer = await held(s, 'POST', r.path, { cookie }, '').finish();
    assert.ok(answer.status === 200 || answer.status === 201, JSON.stringify(answer.json));
    assert.equal(await r.state(s), r.changed);
    assert.equal(undoLines(s), lines + 1);
  });
}

test('POST /api/projects with a body: a token revoked while the body arrives still changes nothing', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'full' })).json.token as string;
  const id = (await s.call('GET', '/api/tokens')).json.find((x: any) => x.name === 'victim').id as string;
  const post = held(s, 'POST', '/api/projects', { ...asToken(victim), 'content-type': 'application/json' }, JSON.stringify({ name: 'Kept out' }));
  await settle();
  await s.call('DELETE', `/api/tokens/${id}`);
  const answer = await post.finish();
  assert.equal(answer.status, 401);
  assert.equal(count(s, 'projects'), 0);
});

// ---------- the runner's log piece ----------

/** A machine with a claimed job, as in engine-runner-routes.test.ts. */
async function withJob(s: Server) {
  const { code } = createJoinCode(s.db);
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name: 'Laptop', cores: 4 } }));
  assert.equal(joined.status, 201, JSON.stringify(joined.json));
  const token = joined.json.token as string;
  seedProject(s.db, joined.json.machine_id as string);
  const claimed = await s.withToken(token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(claimed.json.job, 'a job was claimed');
  return { token, machineId: joined.json.machine_id as string, jobId: claimed.json.job.id as string };
}

const logPath = (s: Server, jobId: string) => join(s.dir, 'logs', jobId, 'job.log');
const logText = (s: Server, jobId: string) => (existsSync(logPath(s, jobId)) ? readFileSync(logPath(s, jobId), 'utf8') : '');

test('PUT /api/runner/jobs/:id/log: a machine token revoked while the piece arrives appends nothing', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const url = `/api/runner/jobs/${m.jobId}/log?offset=0`;
  const put = held(s, 'PUT', url, { ...asToken(m.token), 'content-type': 'text/plain' }, 'hello ');
  await settle();
  assert.equal(s.db.prepare('DELETE FROM api_tokens WHERE machine_id=?').run(m.machineId).changes, 1);
  const answer = await put.finish();
  assert.equal(answer.status, 401);
  assert.equal(answer.json.error, BAD_TOKEN);
  assert.equal(logText(s, m.jobId), '');
  assert.equal(existsSync(logPath(s, m.jobId)), false);
});

test('PUT /api/runner/jobs/:id/log: a machine token that is not revoked appends its piece', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const first = await held(s, 'PUT', `/api/runner/jobs/${m.jobId}/log?offset=0`, { ...asToken(m.token), 'content-type': 'text/plain' }, 'hello ').finish();
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { ok: true, size: 6 });
  const second = await held(s, 'PUT', `/api/runner/jobs/${m.jobId}/log?offset=6`, { ...asToken(m.token), 'content-type': 'text/plain' }, 'world').finish();
  assert.deepEqual(second.json, { ok: true, size: 11 });
  assert.equal(logText(s, m.jobId), 'hello world');
  assert.equal(all(s.db, 'SELECT 1 FROM api_tokens WHERE scope=?', 'runner').length, 1);
});
