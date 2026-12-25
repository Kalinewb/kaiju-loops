// A computer that cannot keep the AI inside the project folder is handed no tests: Now's idle line says that wait, and when
// that computer stops answering every place that shows it says it is away instead. Worked out when read.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { setPhase } from '../server/engine/apply.ts';
import { Hub } from '../server/stream.ts';
import type { Words } from '../shared/api.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, all, joinMachine, seedProject } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

process.env.TZ = 'UTC';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
const NOW = T0 + 40 * 60_000;
const AWAY = words('waiting_machine_away', { machineName: 'Laptop', since: new Date(T0).toISOString().slice(11, 16) });
const sandbox = (name = 'Laptop') => words('waiting_sandbox', { machine: name, machineName: name, why: 'no sandbox (bwrap is missing)' });
const both = ({ tech, plain }: Words) => ({ tech, plain });

/** A loop in this state on one computer, with no task. */
async function world(t: TestContext, state: 'running' | 'stopping' = 'running') {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = createApp({ db, auth, hub: new Hub(), trustProxy: true, now: () => NOW });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const get = async (path: string) => {
    const res = await app.request(path, { headers: { ...headers, cookie } });
    assert.equal(res.status, 200, path);
    return await res.json() as any;
  };
  const laptop = joinMachine(db);
  seedProject(db, laptop.machine_id);
  db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  db.prepare("UPDATE projects SET setup_state='ready'").run();
  db.prepare('UPDATE loops SET state=?').run(state);
  let seq = 0;
  const task = (stage: string, project = 'p1') => {
    const id = `N-${++seq}`;
    addTask(db, id, seq, { files: [`f${seq}`] });
    db.prepare('UPDATE tasks SET project_id=?, stage=? WHERE id=?').run(project, stage, id);
    return id;
  };
  /** A task that waits because the computer refuses, as the engine records it: tests to be run, or one ready to start. */
  const refused = (stage: 'tests' | 'ready' = 'tests', since = T0, project = 'p1', name = 'Laptop') => {
    const id = task(stage, project);
    setPhase(db, { id, project_id: project }, { phase: stage === 'tests' ? 'waiting_tests' : 'waiting_start', cause: { code: 'waiting_sandbox', params: { machine: name, machineName: name, why: 'no sandbox (bwrap is missing)' } } }, since);
    return id;
  };
  const now = async (project?: string): Promise<NowAnswer> => get(`/api/now?since=0${project ? `&project=${project}` : ''}`);
  const idle = async () => both((await now()).figures.idle);
  const asleep = () => db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(T0, laptop.machine_id);
  const heartbeat = async () => {
    const res = await app.request('/api/runner/heartbeat', { method: 'POST', headers: { ...headers, authorization: `Bearer ${laptop.token}` }, body: JSON.stringify({ running: [] }) });
    assert.equal(res.status, 200);
  };
  return { db, get, task, refused, now, idle, asleep, heartbeat };
}

const stoppingAnd = (why: Words) => {
  const stopping = words('loop_stopping');
  return { tech: `${stopping.tech} · ${why.tech}`, plain: `${stopping.plain} ${why.plain}` };
};

test('a running loop whose only work waits for tests the computer cannot run says so', async (t) => {
  const w = await world(t);
  w.refused();
  assert.deepEqual(await w.idle(), both(sandbox()));
});

test('a stopping loop says it after its own sentence', async (t) => {
  const w = await world(t, 'stopping');
  w.refused();
  assert.deepEqual(await w.idle(), stoppingAnd(sandbox()));
});

test('beside work that is moving the usual line stays', async (t) => {
  for (const [state, usual] of [['running', 'idle_nothing_ready'], ['stopping', 'loop_stopping']] as const) {
    const w = await world(t, state);
    w.refused();
    w.task('merging');
    assert.deepEqual(await w.idle(), both(words(usual)), state);
  }
});

test('of two held tasks the one that waited longest is spoken of', async (t) => {
  const w = await world(t);
  w.refused('tests', T0 + 2000);
  setPhase(w.db, { id: w.task('review'), project_id: 'p1' }, { phase: 'waiting_start', cause: { code: 'waiting_review', params: {} } }, T0 + 1000);
  assert.deepEqual(await w.idle(), both(words('waiting_review')));
  w.refused('tests', T0);
  assert.deepEqual(await w.idle(), both(sandbox()));
});

test('with the computer asleep everything says it is away, and after a heartbeat the sandbox words are back', async (t) => {
  for (const state of ['running', 'stopping'] as const) {
    const w = await world(t, state);
    const id = w.refused();
    const shown = async () => {
      const answer = await w.now();
      return {
        card: answer.cards.find((c) => c.id === id)!.status,
        detail: (await w.get(`/api/tasks/${id}`)).status as Words,
        ask: (await w.get('/api/ask?q=waiting&since=0')).groups.find((g: any) => g.tasks.some((x: any) => x.id === id)).text as Words,
        tests: answer.figures.tests.cause,
        idle: answer.figures.idle,
      };
    };
    const says = async (why: Words) => {
      const got = await shown();
      for (const [place, x] of Object.entries(got)) {
        assert.ok(x.plain.includes(why.plain), `${state} ${place}: ${x.plain}`);
        assert.ok(x.tech.includes(why.tech), `${state} ${place}: ${x.tech}`);
      }
    };
    await says(sandbox());
    w.asleep();
    await says(AWAY);
    assert.deepEqual(await w.idle(), both(AWAY), state);
    await w.heartbeat();
    await says(sandbox());
  }
});

test('a ready task with this cause is spoken of too', async (t) => {
  const w = await world(t);
  w.refused('ready');
  assert.deepEqual(await w.idle(), both(sandbox()));
});

test('with two projects and none chosen the project is named', async (t) => {
  const w = await world(t);
  const other = joinMachine(w.db, 'Desktop').machine_id;
  w.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(other, T0);
  w.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  w.refused('tests', T0, 'p2', 'Desktop');
  const { idle, idleProject } = (await w.now()).figures;
  assert.deepEqual(both(idle), both(sandbox('Desktop')));
  assert.deepEqual(idleProject, { tech: 'M', plain: 'Mill' });
  assert.equal((await w.now('p2')).figures.idleProject, undefined);
});

test('reading writes nothing', async (t) => {
  const w = await world(t);
  const id = w.refused();
  w.refused('ready');
  w.asleep();
  const written = () => ['machines', 'tasks', 'phases', 'events', 'jobs', 'changes'].map((table) => all(w.db, `SELECT * FROM ${table} ORDER BY rowid`));
  const before = written();
  await w.now();
  await w.get(`/api/tasks/${id}`);
  await w.get('/api/ask?q=waiting&since=0');
  assert.deepEqual(written(), before);
});
