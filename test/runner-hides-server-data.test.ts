// An installed runner is not beside the server's code and has no VIBMNGR_DATA, so the server says at hello where its
// data folder is, and the runner hides it from every run and check. The server is real; jobs are handed to the runner
// directly, and a stand-in for bwrap writes down how it was called.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { BuildResult, CheckSpec, HelloRequest, JobPayload, JobResult } from '../shared/runner-api.ts';
import { joinMachine } from './helpers/engine.ts';
import { makeRemote } from './helpers/git.ts';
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

/** The fake provider, with one process started first, so that every kind of run shows its sandbox. */
const starting: ProviderAdapter = {
  ...fakeAdapter,
  async run(run) {
    await new Promise<void>((done, fail) => { run.spawn(process.execPath, ['-e', ''], { cwd: run.cwd, stdio: 'ignore' }).on('error', fail).on('close', () => done()); });
    return fakeAdapter.run(run);
  },
};

const NOT_SENT = Symbol('the field is left out');
const AS_THE_SERVER_SAYS = Symbol('what the real server answers');
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/** A real test server with a data folder, a joined runner with a made-up home, and a queue of jobs for it. */
async function world(t: TestContext, o: { runnerInData?: boolean } = {}) {
  const s = setup();
  const remote = makeRemote();
  const data = realpathSync(s.dir);
  writeFileSync(join(data, 'secrets.json'), 'made-up-private-text');
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-hidedata-')));
  const root = join(o.runnerInData ? data : base, 'runner'), userHome = join(base, 'home');
  mkdirSync(userHome, { recursive: true });
  const { bwrap, calls } = standIn(base);

  const hello = { folder: AS_THE_SERVER_SAYS as unknown };
  const queue: { id: string; payload: JobPayload }[] = [];
  /** Everything the runner sent about its jobs: log text, events and results. */
  const sent: string[] = [];
  const results: (JobResult | undefined)[] = [];
  const net: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/runner/', '');
    if (path === 'claim') { const next = queue.shift(); return json({ job: next ? { ...next, lease_until: Date.now() + 60_000 } : null }); }
    if (path === 'heartbeat') return json({ commands: [] });
    if (path === 'worktrees') return json({ discard: [] });
    if (path.startsWith('jobs/')) {
      const body = String(init?.body ?? '');
      sent.push(body);
      if (path.endsWith('/finish')) results.push((JSON.parse(body) as { result?: JobResult }).result);
      return json({ ok: true, stored: 0, size: Number(url.searchParams.get('offset') ?? 0) + Buffer.byteLength(body) });
    }
    const headers = { ...(init?.headers as Record<string, string>), 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
    const res = await s.app.request(url.pathname, { ...init, headers });
    if (path !== 'hello' || hello.folder === AS_THE_SERVER_SAYS) return res;
    const { data_folder: _, ...rest } = await res.json() as Record<string, unknown>;
    return json(hello.folder === NOT_SENT ? rest : { ...rest, data_folder: hello.folder });
  };

  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: 'http://vibmngr.test' }).config, home: root, tokenFile: join(root, 'token'), adapter: starting.kind, name: 'Test laptop',
    fetch: net, adapters: registryOf([starting]), sandbox: { platform: 'linux', available: () => true, bwrap, home: userHome, hidden: [] },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const runner = new Runner(config);
  t.after(async () => { await runner.stop(); remote.close(); rmSync(base, { recursive: true, force: true }); s.close(); });

  let jobs = 0;
  /** Runs one job to its end. Returns its result and the arguments of everything it started. */
  const run = async (payload: JobPayload) => {
    queue.push({ id: `job-${++jobs}`, payload });
    const before = calls().length;
    assert.equal(await runner.runOnce(), true);
    return { result: results.at(-1), started: calls().slice(before) };
  };

  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const task = (checks: CheckSpec[]) => ({ id: 'N-1', title: 't', body: 'Make a file.', hint: null, checks, files: [], allow_test_edits: false });
  const attempt = (n: number) => ({ id: `a${n}`, n, branch: `loop/N-1-a${n}` });
  const role = { provider_kind: null, model: null, tier: 'standard' as const, effort: 'medium' as const };
  const build = (n = 1): JobPayload => ({ kind: 'build', project, task: task([]), attempt: attempt(n), role, last_failure: null, max_seconds: 30, max_usd: null });
  const review = (made: BuildResult): JobPayload => ({ kind: 'review', project, task: task([]), attempt: attempt(1), role, base_sha: made.base_sha!, head_sha: made.head_sha!, max_seconds: 30, max_usd: null });
  const checks = (made: BuildResult, cmd = 'true'): JobPayload => ({
    kind: 'checks', project, task: task([{ cmd, expect: 'exit0' }]), attempt: attempt(1), base_sha: made.base_sha!, head_sha: made.head_sha!, timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  /** A role in an empty folder. */
  const plain = (): JobPayload => ({
    kind: 'role', role_name: 'plain', person_id: null, provider_id: 'pv1', project, attempt_id: 'a1', prompt: 'Say it plainly.',
    schema: { type: 'object', properties: { plain: { type: 'string' } } }, role, max_seconds: 30, max_usd: null,
  });
  /** The next hello answers with this data folder. */
  const says = async (folder: unknown) => { hello.folder = folder; await runner.connect(); };

  return { s, data, base, root, userHome, runner, sent, run, build, review, checks, plain, says };
}

const has = (args: string[], ...wanted: string[]) => args.some((_, i) => wanted.every((arg, j) => args[i + j] === arg));
const covers = (args: string[], folder: string) => has(args, '--tmpfs', folder);
const emptied = (args: string[]) => args.flatMap((arg, i) => (arg === '--tmpfs' ? [args[i + 1]!] : []));

/** Where a path inside the sandbox leads on the machine (null: nowhere) and whether it can be changed there. */
function inside(args: string[], path: string): { from: string | null; writable: boolean } {
  let place: { from: string | null; writable: boolean } = { from: path, writable: false };
  for (let i = 0; i < args.length; i++) {
    const op = args[i]!;
    const bind = op === '--bind' || op === '--ro-bind';
    if (!bind && !['--tmpfs', '--dev', '--proc'].includes(op)) continue;
    const at = args[bind ? i + 2 : i + 1]!;
    if (at === '/' || path === at || path.startsWith(`${at}/`)) {
      place = bind ? { from: at === '/' ? path : args[i + 1]! + path.slice(at.length), writable: op === '--bind' } : { from: null, writable: false };
    }
    i += bind ? 2 : 1;
  }
  return place;
}

test('hello gives the server\'s absolute data folder, and a server without one gives none', async (t) => {
  const request: HelloRequest = { version: '0.1.0', os: 'linux', cores: 1, mem_mb: 1, providers: [], in_flight: [] };
  const ask = async (app: Parameters<typeof setup>[0]) => {
    const s = setup(app); t.after(s.close);
    const reply = await s.withToken(joinMachine(s.db).token, 'POST', '/api/runner/hello', request);
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    return { s, hello: reply.json as Record<string, unknown> };
  };
  const usual = await ask({});
  assert.equal(usual.hello.data_folder, usual.s.dir);
  const named = relative(process.cwd(), usual.s.dir);
  assert.equal((await ask({ app: { dataDir: named } })).hello.data_folder, usual.s.dir, 'a relative folder is sent whole');
  for (const dataDir of ['', undefined]) assert.equal('data_folder' in (await ask({ app: { dataDir } })).hello, false);
});

test('after hello, a build, a review, a role in an empty folder and a check each cover the data folder', scripted, async (t) => {
  const w = await world(t);
  const built = await w.run(w.build());
  const made = built.result as BuildResult;
  assert.equal(made.outcome, 'ok', JSON.stringify(made));
  const all = [['build', built], ['checks', await w.run(w.checks(made))], ['review', await w.run(w.review(made))], ['empty folder', await w.run(w.plain())]] as const;
  for (const [name, { result, started }] of all) {
    assert.ok(result && ['ok', 'passed'].includes(result.outcome), `${name}: ${JSON.stringify(result)}`);
    assert.ok(started.length > 0, `${name} started something`);
    for (const args of started) assert.ok(covers(args, w.data), `${name}: ${args.join(' ')}`);
  }
});

test('a data folder that is not on this computer adds nothing, and the job runs', scripted, async (t) => {
  const w = await world(t);
  const away = join(w.base, 'not-here', 'data');
  await w.says(away);
  const { result, started } = await w.run(w.plain());
  assert.equal(result?.outcome, 'ok');
  assert.ok(started.length > 0);
  for (const args of started) assert.equal(args.some((arg) => arg.includes('not-here')), false);
});

test('a relative path, the top folder, a number and no field at all change nothing and break nothing', scripted, async (t) => {
  const w = await world(t);
  const hidden = async (folder: unknown) => {
    await w.says(folder);
    const { result, started } = await w.run(w.plain());
    assert.equal(result?.outcome, 'ok', `${String(folder)}: ${JSON.stringify(result)}`);
    return emptied(started[0]!);
  };
  const without = await hidden(NOT_SENT);
  assert.equal(without.includes(w.data), false);
  // The relative path leads to the real data folder, so taking it would show.
  for (const folder of [relative(process.cwd(), w.data), '/', '//', '/tmp/..', 42, null, '', [w.data]]) {
    assert.deepEqual(await hidden(folder), without, JSON.stringify(folder));
  }
});

test('the folder of a second hello counts for the next job', scripted, async (t) => {
  const w = await world(t);
  const moved = join(w.base, 'moved-data');
  mkdirSync(moved);
  const first = (await w.run(w.plain())).started[0]!;
  assert.deepEqual([covers(first, w.data), covers(first, moved)], [true, false]);
  await w.says(moved);
  const second = (await w.run(w.plain())).started[0]!;
  assert.deepEqual([covers(second, w.data), covers(second, moved)], [false, true]);
});

test('with the runner\'s folder inside the data folder, the worktree is writable and the clone readable, and the rest is covered', scripted, async (t) => {
  const w = await world(t, { runnerInData: true });
  const clone = join(w.root, 'repos', 'N', '.git'), worktree = join(w.root, 'worktrees', 'N', 'N-1-a1');
  const built = await w.run(w.build());
  const made = built.result as BuildResult;
  assert.equal(made.outcome, 'ok', JSON.stringify(made));
  for (const { started } of [built, await w.run(w.checks(made))]) {
    assert.ok(started.length > 0);
    for (const args of started) {
      assert.ok(covers(args, w.data));
      assert.deepEqual(inside(args, join(worktree, 'README.md')), { from: join(worktree, 'README.md'), writable: true });
      assert.equal(inside(args, join(clone, 'config')).from, join(clone, 'config'));
      assert.equal(inside(args, join(clone, 'config')).writable, false);
      for (const path of [join(w.data, 'secrets.json'), join(w.data, 'vibmngr.db'), join(w.root, 'repos', 'Other', 'file')]) assert.equal(inside(args, path).from, null, path);
      assert.ok([null, '/dev/null'].includes(inside(args, join(w.root, 'token')).from), 'the token');
    }
  }
});

test('a link to the data folder covers the place it leads to', scripted, async (t) => {
  const w = await world(t);
  const link = join(w.base, 'link-to-data');
  symlinkSync(w.data, link);
  await w.says(link);
  const args = (await w.run(w.plain())).started[0]!;
  assert.ok(covers(args, w.data));
  assert.equal(args.includes(link), false);
});

test('the data folder\'s path is in no log line, event, result or console line, of a job that passes and one that fails', scripted, async (t) => {
  const printed: string[] = [];
  for (const name of ['log', 'error', 'warn', 'info'] as const) t.mock.method(console, name, (...line: unknown[]) => { printed.push(line.join(' ')); });
  const w = await world(t);
  const made = (await w.run(w.build())).result as BuildResult;
  assert.equal((await w.run(w.checks(made))).result?.outcome, 'passed');
  const failed = await w.run(w.checks(made, 'echo no; exit 3'));
  assert.equal(failed.result?.outcome, 'failed');
  assert.ok(covers(failed.started[0]!, w.data), 'the folder was in use');
  const all = w.sent.join('\n');
  assert.match(all, /sandbox_on/, 'the log was caught');
  assert.match(all, /model_run/, 'the events were caught');
  assert.equal(`${all}\n${printed.join('\n')}`.includes(w.data), false);
});

test('each file with a package sign-in is covered when it is there and left out when it is not', scripted, async (t) => {
  const w = await world(t);
  const files = ['.cargo/credentials', '.cargo/credentials.toml', '.pypirc', '.yarnrc.yml', '.gem/credentials', '.local/share/gem/credentials', '.pgpass'].map((name) => join(w.userHome, name));
  const covered = (args: string[], file: string) => has(args, '--ro-bind', '/dev/null', file);
  const absent = (await w.run(w.plain())).started[0]!;
  for (const file of files) assert.equal(absent.includes(file), false, file);
  for (const file of files) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, 'made-up-private-text'); }
  const present = (await w.run(w.plain())).started[0]!;
  for (const file of files) assert.ok(covered(present, file), file);
});
