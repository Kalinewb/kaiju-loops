// A review held for a usage limit, the pace or the reserve keeps the reason that was recorded, and only a claim by the
// computer that holds the change renews it. While that computer is away it is what the review waits for, so Now says so
// and names no time. Worked out when read, so nothing is written.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { Hub } from '../server/stream.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult } from '../runner/adapters/types.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import type { WordCode, WordParams } from '../shared/words.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { joinMachine, one, seedProject } from './helpers/engine.ts';
import { PASSWORD, setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
const at = (h: number, m: number) => new Date(2026, 11, 22, h, m).getTime();
const SEEN = at(13, 20);
const PLAIN = 'Waits for the computer "Laptop", which has not answered since 13:20. Work goes on when it is back.';
const TECH = 'machine asleep since 13:20';
/** The three holds of a queued review, each naming 14:05, as the engine records them (server/engine/claim.ts). */
const HOLDS: [WordCode, string, WordParams][] = [
  ['waiting_limit', 'waiting_limit', { window: 'week', until: '14:05' }],
  ['waiting_pace', 'waiting_start', { used: 40, share: 30, next: '14:05' }],
  ['waiting_reserve', 'waiting_start', { reserve: 20, job: 'maintain', next: '14:05' }],
];

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  let time = at(13, 30);
  const app = createApp({ db, auth, hub: new Hub(), trustProxy: true, now: () => time });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const get = async (path: string) => await (await app.request(path, { headers: { ...headers, cookie } })).json() as any;
  const laptop = joinMachine(db);
  seedProject(db, laptop.machine_id);
  const machine = (state: string) => db.prepare('UPDATE machines SET state=?, last_seen_at=? WHERE id=?').run(state, SEEN, laptop.machine_id);
  const heartbeat = async () => {
    const res = await app.request('/api/runner/heartbeat', { method: 'POST', headers: { ...headers, authorization: `Bearer ${laptop.token}` }, body: JSON.stringify({ running: [] }) });
    assert.equal(res.status, 200);
  };
  /** Puts N-1, the only task, in review with this hold as its open phase. */
  const hold = ([code, name, params]: (typeof HOLDS)[number]) => {
    const w = words(code, params);
    db.prepare("UPDATE tasks SET stage='review' WHERE id='N-1'").run();
    db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES ('ph','N-1','p1',?,?,?,?,?)")
      .run(name, code, w.tech, w.plain, SEEN);
    return w;
  };
  /** The task's card, its detail and its group in Ask's "waiting", with Now's idle line. */
  const said = async () => {
    const now = await get('/api/now?since=0');
    const card = now.cards.find((c: any) => c.id === 'N-1');
    const detail = await get('/api/tasks/N-1');
    const ask = (await get('/api/ask?q=waiting&since=0')).groups.find((g: any) => g.tasks.some((x: any) => x.id === 'N-1'))?.text;
    return { card: card.status, line: card.line, detail: detail.status, ask, idle: now.figures.idle };
  };
  const rows = () => ['tasks', 'phases', 'jobs', 'events'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  return { db, said, machine, heartbeat, hold, rows, goTo: (h: number, m: number) => { time = at(h, m); } };
}

type Said = Awaited<ReturnType<Awaited<ReturnType<typeof start>>['said']>>;
const lines = (got: Said) => [got.card, got.detail, got.ask];

/** The card, the detail, Ask and the idle line name the computer and since when, and no time of the hold. */
function away(got: Said) {
  for (const x of [...lines(got), got.idle]) {
    assert.ok(x?.plain.includes(PLAIN), x?.plain);
    assert.ok(x?.tech.includes(TECH), x?.tech);
    assert.ok(!x.plain.includes('14:05') && !x.tech.includes('14:05'), `${x.plain} · ${x.tech}`);
  }
  assert.equal(got.card.plain, got.detail.plain);
  assert.equal(got.line, 'waiting');
}

/** The card, the detail and Ask say the recorded words of the hold. */
function held(got: Said, w: { tech: string; plain: string }) {
  for (const x of lines(got)) {
    assert.ok(x?.plain.includes(w.plain), x?.plain);
    assert.ok(x?.tech.includes(w.tech), x?.tech);
    assert.ok(!x.plain.includes(PLAIN) && !x.tech.includes(TECH), `${x.plain} · ${x.tech}`);
  }
}

for (const h of HOLDS) {
  test(`a review held by ${h[0]} says its computer is away, before and after the time it named, until it reports again`, async (t) => {
    const s = await start(t);
    const w = s.hold(h);
    s.machine('ready');
    held(await s.said(), w);
    s.machine('asleep');
    const rows = s.rows();
    for (const [hour, minute] of [[13, 30], [15, 0]]) {
      s.goTo(hour, minute);
      for (const state of ['running', 'stopping']) {
        s.db.prepare('UPDATE loops SET state=?').run(state);
        away(await s.said());
      }
    }
    assert.deepEqual(s.rows(), rows);
    s.db.prepare("UPDATE loops SET state='running'").run();
    await s.heartbeat();
    held(await s.said(), w);
    assert.deepEqual(s.rows()[1], rows[1], 'the recorded reason never changed');
  });
}

for (const [name, arrange, state] of [
  ['a task the owner keeps', 'UPDATE tasks SET assignee_owner=1', 'asleep'],
  ['a stopped loop', "UPDATE loops SET state='stopped'", 'asleep'],
  ["an 'offline' computer", null, 'offline'],
] as const) {
  test(`with ${name}, a held review says what it says on a computer that answers`, async (t) => {
    const s = await start(t);
    s.hold(HOLDS[0]);
    if (arrange) s.db.exec(arrange);
    s.machine('ready');
    const ready = await s.said();
    s.machine(state);
    assert.deepEqual(await s.said(), ready);
  });
}

test('a review hits a limit, the computer goes quiet, the reset passes, and Now names the computer', async (t) => {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  let ahead = 0;
  const now = () => Date.now() + ahead;
  s.app.engine.now = now;
  const resetsAt = now() + 60 * 60_000;
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Laptop', sandbox: { available: () => false, allowUnsandboxed: true },
    adapters: registryOf([{
      ...fakeAdapter,
      async run(run): Promise<RoleResult> {
        if ((run.output?.schema as { title?: string } | undefined)?.title !== 'review') return fakeAdapter.run(run);
        return { state: 'limit', text: '', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 0, limit: { window: 'five_hour', resetsAt, tech: 'the plan limit was reached' } };
      },
    }]),
  };
  await joinServer(config, createJoinCode(s.db).code);
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  const body = `Make built.txt.\nFAKE-SCRIPT: ${JSON.stringify({ build: { files: [{ path: 'built.txt', content: 'built\n' }], commit: 'Add built.txt' } })}`;
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body, files: ['built.txt'], engineersMax: 1 });
  await s.login();
  const status = async () => (await s.call('GET', '/api/tasks/N-1')).json.status as { tech: string; plain: string };

  for (const step of ['build', 'tests', 'review']) assert.equal(await runner.runOnce(), true, step);
  const until = timeOfDay(resetsAt);
  assert.ok((await status()).plain.includes(`usage limit to reset at ${until}`), (await status()).plain);

  ahead = 2 * 60 * 60_000;
  expireLeases(s.app.engine);
  assert.equal(one<{ state: string }>(s.db, 'SELECT state FROM machines').state, 'asleep');
  const got = await status();
  assert.match(got.plain, /^Waits for the computer "Laptop", which has not answered since /);
  assert.match(got.tech, /^machine asleep since /);
  assert.ok(!got.plain.includes(until) && !got.tech.includes('provider limit'), `${got.plain} · ${got.tech}`);
});
