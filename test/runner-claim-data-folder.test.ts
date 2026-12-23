// The server's data folder can move while VibMngr is stopped, with no failed call to bring a new hello. So each claimed
// job says where it is now, and the runner hides that place before the job starts. The server is real; a stand-in for
// bwrap writes down how it was called.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import type { JobPayload, JobResult } from '../shared/runner-api.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

delete process.env.VIBMNGR_DATA;

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };

/** A stand-in for bwrap: writes down its arguments, then runs the command after `--`. */
function standIn(dir: string): { bwrap: string; calls: () => string[][] } {
  const file = join(dir, 'calls.jsonl'), bwrap = join(dir, 'bwrap');
  writeFileSync(bwrap, `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const all = process.argv.slice(2), end = all.indexOf('--');
const command = all.slice(end + 1);
appendFileSync(${JSON.stringify(file)}, JSON.stringify(all.slice(0, end)) + '\\n');
const run = require('node:child_process').spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
process.exit(run.status ?? 1);
`);
  chmodSync(bwrap, 0o755);
  return { bwrap, calls: () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]) : []) };
}

/** The fake provider, with one process started first, so that the run shows its sandbox. */
const starting: ProviderAdapter = {
  ...fakeAdapter,
  async run(run) {
    await new Promise<void>((done, fail) => { run.spawn(process.execPath, ['-e', ''], { cwd: run.cwd, stdio: 'ignore' }).on('error', fail).on('close', () => done()); });
    return fakeAdapter.run(run);
  },
};

const NOT_SENT = Symbol('the field is left out');
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/** A real test server with a data folder, and a joined runner whose claims are answered here. */
async function world(t: TestContext) {
  const s = setup();
  const data = realpathSync(s.dir);
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-claimdata-')));
  const root = join(base, 'runner'), userHome = join(base, 'home');
  mkdirSync(userHome);
  const { bwrap, calls } = standIn(base);

  const queue: { id: string; payload: JobPayload; folder: unknown }[] = [];
  /** Everything the runner sent about its jobs: log text, events and results. */
  const sent: string[] = [];
  const results: (JobResult | undefined)[] = [];
  const count = { hello: 0, claim: 0 };
  const net: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/runner/', '');
    if (path === 'claim') {
      count.claim++;
      const next = queue.shift();
      if (!next) return json({ job: null });
      const { folder, ...job } = next;
      return json({ job: { ...job, lease_until: Date.now() + 60_000 }, ...(folder === NOT_SENT ? {} : { data_folder: folder }) });
    }
    if (path === 'heartbeat') return json({ commands: [] });
    if (path === 'worktrees') return json({ discard: [] });
    if (path.startsWith('jobs/')) {
      const body = String(init?.body ?? '');
      sent.push(body);
      if (path.endsWith('/finish')) results.push((JSON.parse(body) as { result?: JobResult }).result);
      return json({ ok: true, stored: 0, size: Number(url.searchParams.get('offset') ?? 0) + Buffer.byteLength(body) });
    }
    if (path === 'hello') count.hello++;
    const headers = { ...(init?.headers as Record<string, string>), 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
    return s.app.request(url.pathname, { ...init, headers });
  };

  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: 'http://vibmngr.test' }).config, home: root, tokenFile: join(root, 'token'), adapter: starting.kind, name: 'Test laptop',
    fetch: net, adapters: registryOf([starting]), sandbox: { platform: 'linux', available: () => true, bwrap, home: userHome, hidden: [] },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const runner = new Runner(config);
  t.after(async () => { await runner.stop(); rmSync(base, { recursive: true, force: true }); s.close(); });

  const payload: JobPayload = {
    kind: 'role', role_name: 'plain', person_id: null, provider_id: 'pv1', project: { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: null },
    attempt_id: 'a1', prompt: 'Say it plainly.', schema: { type: 'object', properties: { plain: { type: 'string' } } },
    role: { provider_kind: null, model: null, tier: 'standard', effort: 'medium' }, max_seconds: 30, max_usd: null,
  };
  let jobs = 0;
  /** Runs one job that comes with this data folder. Returns the folders its sandbox covered. */
  const run = async (folder: unknown) => {
    queue.push({ id: `job-${++jobs}`, payload, folder });
    const before = calls().length;
    assert.equal(await runner.runOnce(), true);
    assert.equal(results.at(-1)?.outcome, 'ok', `${String(folder)}: ${JSON.stringify(results.at(-1))}`);
    const started = calls().slice(before);
    assert.ok(started.length > 0, 'the job started something');
    return started[0]!.flatMap((arg, i, args) => (arg === '--tmpfs' ? [args[i + 1]!] : []));
  };
  const folderNamed = (name: string) => { const folder = join(base, name); mkdirSync(folder); return folder; };

  return { data, sent, count, run, folderNamed };
}

test('a job that comes with another folder runs with that one covered, and the next job without one keeps it', scripted, async (t) => {
  const w = await world(t);
  const moved = w.folderNamed('moved-data');
  const first = await w.run(NOT_SENT);
  assert.deepEqual([first.includes(w.data), first.includes(moved)], [true, false]);
  const second = await w.run(moved);
  assert.deepEqual([second.includes(w.data), second.includes(moved)], [false, true]);
  const third = await w.run(NOT_SENT);
  assert.deepEqual([third.includes(w.data), third.includes(moved)], [false, true]);
  assert.deepEqual(w.count, { hello: 1, claim: 3 });
});

test('a job without a folder uses the folder of the hello', scripted, async (t) => {
  const w = await world(t);
  assert.ok((await w.run(NOT_SENT)).includes(w.data));
});

test('a folder that cannot be used leaves the known one covered, and the job runs', scripted, async (t) => {
  const w = await world(t);
  const usual = await w.run(NOT_SENT);
  assert.ok(usual.includes(w.data));
  for (const folder of [relative(process.cwd(), w.folderNamed('elsewhere')), '/', 42, null, '']) {
    assert.deepEqual(await w.run(folder), usual, JSON.stringify(folder));
  }
});

test('the server\'s claim gives its absolute data folder with a job only, and none when it has no data folder', async (t) => {
  const claim = async (app: Parameters<typeof setup>[0]) => {
    const s = setup(app); t.after(s.close);
    const m = joinMachine(s.db);
    const ask = async () => {
      const reply = await s.withToken(m.token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 });
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
      return reply.json as Record<string, unknown>;
    };
    assert.deepEqual(await ask(), { job: null });
    seedProject(s.db, m.machine_id);
    const given = await ask();
    assert.ok(given.job, 'a job was claimed');
    return { s, given };
  };
  const usual = await claim({});
  assert.equal(usual.given.data_folder, usual.s.dir);
  const relatively = await claim({ app: { dataDir: relative(process.cwd(), usual.s.dir) } });
  assert.equal(relatively.given.data_folder, usual.s.dir, 'a relative folder is sent whole');
  assert.equal('data_folder' in (await claim({ app: { dataDir: '' } })).given, false);
});

test('the folder is in nothing the runner sends back', scripted, async (t) => {
  const printed: string[] = [];
  for (const name of ['log', 'error', 'warn', 'info'] as const) t.mock.method(console, name, (...line: unknown[]) => { printed.push(line.join(' ')); });
  const w = await world(t);
  const moved = w.folderNamed('moved-data');
  assert.ok((await w.run(moved)).includes(moved), 'the folder was in use');
  const all = w.sent.join('\n');
  assert.match(all, /sandbox_on/, 'the log was caught');
  assert.match(all, /model_run/, 'the events were caught');
  assert.match(all, /"outcome":"ok"/, 'the result was caught');
  assert.equal(`${all}\n${printed.join('\n')}`.includes(moved), false);
});
