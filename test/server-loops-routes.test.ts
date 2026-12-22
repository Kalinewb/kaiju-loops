// The loops routes, through createApp: the list with both wordings, ready to start, start and stop with Undo,
// the plain refusals, and no undo line when nothing changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { Hub } from '../server/stream.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const hub = new Hub();
  const seen: unknown[] = [];
  const publish = hub.publish.bind(hub);
  hub.publish = ((m: Parameters<Hub['publish']>[0]) => { seen.push(m); return publish(m); }) as Hub['publish'];
  const app = createApp({ db, auth, hub, trustProxy: true });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  const machine = joinMachine(db).machine_id;
  const lines = () => one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM changes').n;
  const state = (id: string) => one<{ state: string; state_reason_code: string | null }>(db, 'SELECT state, state_reason_code FROM loops WHERE project_id=?', id);
  /** A project made through the routes; `ready` finishes its setup. */
  const project = async (name: string, o: { ready?: boolean; machine?: string | null } = {}) => {
    const made = await call('POST', '/api/projects', { name, repo_url: 'https://github.com/example/x.git', machine_id: o.machine === undefined ? machine : o.machine });
    if (o.ready !== false) await call('POST', `/api/projects/${made.json.id}/finish`);
    return made.json.id as string;
  };
  return { db, call, machine, seen, lines, state, project };
}

test('the list has one entry per project, with the state and its reason in both wordings', async (t) => {
  const s = await start(t);
  const draft = await s.project('Draft', { ready: false, machine: null });
  const ready = await s.project('Ready');
  const list = await s.call('GET', '/api/loops');
  assert.equal(list.status, 200);
  assert.equal(list.json.loops.length, 2);
  const [a, b] = list.json.loops;
  assert.deepEqual([a.project_id, a.name, a.stage, a.setup_state, a.state, a.machine], [draft, 'Draft', 'development', 'setting_up', 'setting_up', null]);
  assert.equal(a.reason.code, 'loop_setting_up');
  assert.match(a.reason.plain, /Finish the setup/);
  assert.ok(a.reason.tech);
  assert.equal(typeof a.engineers_max, 'number');
  assert.deepEqual([b.project_id, b.setup_state, b.machine], [ready, 'ready', 'Laptop']);
  assert.equal((await s.call('GET', '/api/loops')).status, 200);
});

test('a finished setup with a loop still stored as setting up reads as ready to start', async (t) => {
  const s = await start(t);
  await s.project('Ready');
  const [l] = (await s.call('GET', '/api/loops')).json.loops;
  assert.equal(l.state, 'setting_up');
  assert.equal(l.reason.code, 'loop_stopped_ready');
  assert.equal(l.reason.plain, 'Stopped: ready to start.');
  assert.ok(!/Finish the setup/.test(l.reason.plain));
});

test('start sets running with its reason, one undo line and the loops topic; Undo puts it back', async (t) => {
  const s = await start(t);
  const id = await s.project('Ready');
  s.db.prepare('UPDATE loops SET engineers_max=3 WHERE project_id=?').run(id);
  s.db.prepare('UPDATE machines SET engineer_slots=3 WHERE id=?').run(s.machine);
  const before = s.lines(); s.seen.length = 0;
  const r = await s.call('POST', `/api/loops/${id}/start`);
  assert.equal(r.status, 200);
  assert.equal(r.json.state, 'running');
  assert.equal(r.json.reason.code, 'loop_running');
  assert.match(r.json.reason.plain, /Running with up to 3 engineers\./);
  assert.equal(s.state(id).state, 'running');
  assert.equal(s.lines(), before + 1);
  assert.ok(r.headers.get('x-change-id'));
  assert.deepEqual(s.seen, [{ topic: 'loops' }]);
  const stored = one<{ state_reason_tech: string; state_reason_plain: string }>(s.db, 'SELECT state_reason_tech, state_reason_plain FROM loops WHERE project_id=?', id);
  assert.ok(stored.state_reason_tech && stored.state_reason_plain);

  const undone = await s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  assert.equal(undone.status, 200);
  assert.equal(s.state(id).state, 'setting_up');
  assert.equal(s.state(id).state_reason_code, null);
});

test('stop sets stopped with the owner words, leaves started tasks alone, and Undo brings the running loop back', async (t) => {
  const s = await start(t);
  const id = await s.project('Ready');
  await s.call('POST', `/api/loops/${id}/start`);
  const key = one<{ key: string }>(s.db, 'SELECT key FROM projects WHERE id=?', id).key;
  s.db.prepare(`INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at)
    VALUES (?,?,1,'T','','building',1,'medium','feature','[{"cmd":"true","expect":"exit0"}]','[]',1,1)`).run(`${key}-1`, id);
  // With a task being built the first Stop only starts the stopping (test/engine-loop-stopping.test.ts); the second one ends it.
  const stopping = await s.call('POST', `/api/loops/${id}/stop`);
  assert.equal(stopping.json.state, 'stopping');
  const before = s.lines(); s.seen.length = 0;
  const r = await s.call('POST', `/api/loops/${id}/stop`);
  assert.equal(r.status, 200);
  assert.equal(r.json.state, 'stopped');
  assert.equal(r.json.reason.code, 'loop_stopped_owner');
  assert.equal(r.json.reason.plain, 'Stopped by you. Start it when you want it to go on.');
  assert.equal(s.lines(), before + 1);
  assert.deepEqual(s.seen, [{ topic: 'loops' }]);
  assert.equal(one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE project_id=?', id).stage, 'building');
  await s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  assert.equal(s.state(id).state, 'stopping');
  await s.call('POST', `/api/undo/${stopping.headers.get('x-change-id')}`);
  assert.equal(s.state(id).state, 'running');
  assert.equal(s.state(id).state_reason_code, 'loop_running');
  // From stopped, Start works again.
  assert.equal((await s.call('POST', `/api/loops/${id}/stop`)).json.state, 'stopping');
  assert.equal((await s.call('POST', `/api/loops/${id}/stop`)).status, 200);
  assert.equal((await s.call('POST', `/api/loops/${id}/start`)).json.state, 'running');
});

test('starting a running loop, or stopping a stopped one, changes nothing and leaves no undo line', async (t) => {
  const s = await start(t);
  const id = await s.project('Ready');
  const stopped = await s.call('POST', `/api/loops/${id}/stop`); // still being set up: nothing to stop
  assert.equal(stopped.status, 200);
  assert.equal(s.state(id).state, 'setting_up');
  await s.call('POST', `/api/loops/${id}/start`);
  const lines = s.lines(); s.seen.length = 0;
  const again = await s.call('POST', `/api/loops/${id}/start`);
  assert.equal(again.status, 200);
  assert.equal(again.json.state, 'running');
  assert.equal(again.headers.get('x-change-id'), null);
  await s.call('POST', `/api/loops/${id}/stop`);
  const lines2 = s.lines();
  const twice = await s.call('POST', `/api/loops/${id}/stop`);
  assert.equal(twice.headers.get('x-change-id'), null);
  assert.equal(s.lines(), lines2);
  assert.equal(lines2, lines + 1);
  assert.equal(s.seen.length, 1); // only the real stop was announced
});

test('start is refused in plain words, changing nothing, for an unknown project, an unfinished setup and no machine', async (t) => {
  const s = await start(t);
  const draft = await s.project('Draft', { ready: false });
  const noMachine = await s.project('Alone', { machine: null });
  const lines = s.lines(); s.seen.length = 0;
  const cases: [string, number, RegExp][] = [
    ['nope', 404, /not in VibMngr any more/],
    [draft, 400, /Finish setting up/],
    [noMachine, 400, /Choose the machine/],
  ];
  for (const [id, status, words] of cases) {
    const r = await s.call('POST', `/api/loops/${id}/start`);
    assert.equal(r.status, status);
    assert.match(r.json.error, words);
    assert.match(r.json.error, /Nothing was changed\.$/);
    assert.equal(r.headers.get('x-change-id'), null);
  }
  assert.equal(s.state(draft).state, 'setting_up');
  assert.equal(s.state(noMachine).state, 'setting_up');
  assert.equal(s.lines(), lines);
  assert.deepEqual(s.seen, []);
  assert.equal((await s.call('POST', '/api/loops/nope/stop')).status, 404);
});

test('the loops routes need a sign-in', async (t) => {
  const s = await start(t);
  void s;
  const db = openDb(':memory:'); t.after(() => db.close());
  const auth = new Auth(db); auth.setPassword(PASSWORD);
  const app = createApp({ db, auth, trustProxy: true });
  assert.equal((await app.request('/api/loops', { headers })).status, 401);
  assert.equal((await app.request('/api/loops/x/start', { method: 'POST', headers })).status, 401);
});
