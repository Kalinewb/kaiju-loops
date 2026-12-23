// A hello is said again after the server was away. One without a usable data folder must not uncover the folder the
// runner already knows: it holds the logins and keys of the whole installation. The server is real, the test replaces the
// data folder in its hello answer, and a stand-in for bwrap writes down how it was called.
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

/** A real test server with a data folder, and a joined runner whose claims are answered here. The hello is the server's
 *  own answer, until the test replaces its data folder. Every console line is kept. */
async function world(t: TestContext) {
  const printed: string[] = [];
  for (const name of ['log', 'error', 'warn', 'info'] as const) t.mock.method(console, name, (...line: unknown[]) => { printed.push(line.join(' ')); });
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
  /** The data folder of the next hellos: the server's own while unset. */
  const answer: { folder?: unknown } = {};
  let hellos = 0;
  const net: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/runner/', '');
    if (path === 'claim') {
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
    const headers = { ...(init?.headers as Record<string, string>), 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
    const reply = await s.app.request(url.pathname, { ...init, headers });
    if (path !== 'hello') return reply;
    hellos++;
    if (!('folder' in answer)) return reply;
    const { data_folder: _own, ...rest } = await reply.json() as Record<string, unknown>;
    return json(answer.folder === NOT_SENT ? rest : { ...rest, data_folder: answer.folder });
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
  /** Says hello again, answered with this data folder. */
  const hello = async (folder: unknown) => {
    answer.folder = folder;
    const before = hellos;
    await runner.connect();
    assert.equal(hellos, before + 1);
  };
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

  /** Nothing the runner sent or printed names any of these folders. */
  const unnamed = (...folders: string[]) => {
    const all = `${sent.join('\n')}\n${printed.join('\n')}`;
    assert.match(all, /sandbox_on/, 'the log was caught');
    assert.match(all, /model_run/, 'the events were caught');
    assert.match(all, /"outcome":"ok"/, 'the result was caught');
    for (const folder of [data, ...folders]) assert.equal(all.includes(folder), false, 'a data folder was named');
  };

  return { data, answer, hello, run, folderNamed, unnamed };
}

/** Values a hello may carry that name no folder to cover. The relative path leads to a real folder. */
const unusable = (realFolder: string): unknown[] => [NOT_SENT, relative(process.cwd(), realFolder), '/', '//', 42, null, ''];

test('after a good hello, a later one without a usable folder leaves the covered folders as they were', scripted, async (t) => {
  const w = await world(t);
  const usual = await w.run(NOT_SENT);
  assert.ok(usual.includes(w.data));
  const elsewhere = w.folderNamed('elsewhere');
  for (const folder of unusable(elsewhere)) {
    await w.hello(folder);
    assert.deepEqual(await w.run(NOT_SENT), usual, String(folder));
  }
  w.unnamed(elsewhere);
});

test('a folder that came with a claimed job stays covered after a hello without a usable one', scripted, async (t) => {
  const w = await world(t);
  const moved = w.folderNamed('moved-data'), elsewhere = w.folderNamed('elsewhere');
  const usual = await w.run(moved);
  assert.ok(usual.includes(moved));
  for (const folder of unusable(elsewhere)) {
    await w.hello(folder);
    assert.deepEqual(await w.run(NOT_SENT), usual, String(folder));
  }
  w.unnamed(moved, elsewhere);
});

test('a second hello with another usable folder covers that one and no longer the first', scripted, async (t) => {
  const w = await world(t);
  assert.ok((await w.run(NOT_SENT)).includes(w.data));
  const moved = w.folderNamed('moved-data');
  await w.hello(moved);
  const after = await w.run(NOT_SENT);
  assert.deepEqual([after.includes(w.data), after.includes(moved)], [false, true]);
  w.unnamed(moved);
});

test('a runner that never got a usable folder covers none, and its job runs', scripted, async (t) => {
  const w = await world(t);
  const elsewhere = w.folderNamed('elsewhere');
  let none: string[] | undefined;
  for (const folder of unusable(elsewhere)) {
    w.answer.folder = folder; // already the answer to the first hello, which the first job brings
    if (none) await w.hello(folder);
    const covered = await w.run(NOT_SENT);
    assert.deepEqual(covered, none ??= covered, String(folder));
  }
  assert.ok(none);
  assert.deepEqual([none.includes(w.data), none.includes(elsewhere)], [false, false]);
  // A usable folder adds itself and nothing else, so none was covered in its place before.
  const moved = w.folderNamed('moved-data');
  await w.hello(moved);
  assert.deepEqual((await w.run(NOT_SENT)).filter((folder) => !none.includes(folder)), [moved]);
  w.unnamed(elsewhere, moved);
});
