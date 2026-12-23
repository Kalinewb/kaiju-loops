// An AI provider's address and key reach a runner inside the claim of a build or review that uses that provider, and
// nowhere else: not a row, not a log, not an event, not a result. The key is a fake one, the provider is a local fake
// HTTP server, and the data folder is a temporary one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { claimWork } from '../server/engine/claim.ts';
import { providerKey } from '../server/engine/keys.ts';
import { finishWork } from '../server/engine/report.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import type { ClaimedJob } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';
import { T0, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { createOpenAiCompatAdapter } from '../runner/adapters/openai-compat.ts';

const KEY = 'sk-test-0123456789abcdefXYZ-not-a-real-key';
const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const PASS = { pass: true, summary: 'Looks right.', findings: [] };

interface Seen { url?: string; authorization?: string; model?: string }
type Reply = (req: IncomingMessage) => { status: number; body: unknown };

/** A provider that speaks the chat-completions API, and remembers what it was asked. */
async function fakeProvider(reply: Reply = () => ({ status: 200, body: { choices: [{ message: { content: JSON.stringify(PASS) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } })) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let text = '';
    req.on('data', (c) => { text += c; });
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, model: JSON.parse(text || '{}').model });
      const r = reply(req);
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { seen, url, close: () => { server.closeAllConnections(); server.close(); } };
}

/** A machine, a project with one ready task, and its data folder. The task is given to a person on `kind`, when there is one. */
function world(o: { kind?: 'openai-compat' | 'claude-code' | null; baseUrl?: string | null; repo?: string | null } = {}) {
  const s = setup();
  const ctx = makeCtx(s.db, clock(Date.now()), s.dir);
  const keysFile = join(s.dir, 'secrets.json');
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId, { repoUrl: o.repo ?? null, checks: [{ cmd: 'true', expect: 'exit0' }] });
  const kind = o.kind === undefined ? 'openai-compat' : o.kind;
  if (kind) {
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)')
      .run('pv1', kind, 'Provider', o.baseUrl === undefined ? 'http://127.0.0.1:1/v1' : o.baseUrl, JSON.stringify([{ id: 'local-model', tier: 'standard' }]), T0);
    s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('e1','p1','engineer','Engineer','pv1')").run();
    s.db.prepare("UPDATE tasks SET assignee_person_id='e1'").run();
  }
  const keep = (body: string) => writeFileSync(keysFile, body, { mode: 0o600 });
  const keepKey = (providerId = 'pv1') => keep(JSON.stringify({ providers: { [providerId]: { api_key: KEY } } }));
  const claim = () => claimWork(ctx, machineId, SLOTS);
  const finish = (job: ClaimedJob, result: object) => finishWork(ctx, machineId, job.id, { result: result as never });
  /** Takes the task through its build and its tests, so that its review is next. Returns the build and the test run as they were handed out. */
  const toReview = (head = 'abc1234', base = 'def5678') => {
    const build = claim()!;
    finish(build, { outcome: 'ok', head_sha: head, base_sha: base, files_changed: ['built.txt'] });
    const checks = claim()!;
    finish(checks, { outcome: 'passed' });
    return { build, checks };
  };
  return { s, ctx, machineId, keysFile, keep, keepKey, claim, finish, toReview };
}

/** Every row of every table, as one text. */
function dump(db: DatabaseSync): string {
  const tables = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  return tables.map((t) => JSON.stringify(all(db, `SELECT * FROM "${t.name}"`))).join('\n');
}

/** Every file under the data folder except the key file itself: the database and its journal, the job logs, the copies. */
function filesWithKey(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name !== 'secrets.json' && readFileSync(p).includes(KEY)) found.push(p);
    }
  };
  walk(dir);
  return found;
}

/** Everything the server holds, except the key file, says nothing of the key. */
function assertKeyNowhere(s: ReturnType<typeof setup>, what: string) {
  assert.ok(!dump(s.db).includes(KEY), `${what}: a row holds the key`);
  assert.deepEqual(filesWithKey(s.dir), [], `${what}: a file holds the key`);
}

test('a build and a review for a person on an OpenAI-compatible provider carry its address and key, and no row holds the key', (t) => {
  const w = world({ baseUrl: 'http://127.0.0.1:1234/v1' }); t.after(w.s.close);
  w.keepKey();

  const { build, checks } = w.toReview();
  assert.equal(build.payload.kind, 'build');
  assert.deepEqual(build.connection, { base_url: 'http://127.0.0.1:1234/v1', api_key: KEY });
  assert.equal(checks.payload.kind, 'checks');
  assert.equal('connection' in checks, false, 'a test run gets no connection');

  const review = w.claim()!;
  assert.equal(review.payload.kind, 'review');
  assert.deepEqual(review.connection, { base_url: 'http://127.0.0.1:1234/v1', api_key: KEY });
  assert.equal(JSON.stringify(review.payload).includes(KEY), false, 'the payload itself holds no key');

  // Only the hand-out carries it: the stored job does not, and neither does any other row or file.
  const stored = all<{ kind: string; payload: string; result: string | null }>(w.s.db, 'SELECT kind, payload, result FROM jobs');
  assert.deepEqual(stored.map((j) => j.kind).sort(), ['build', 'checks', 'review']);
  for (const j of stored) assert.doesNotMatch(j.payload, /connection|api_key|base_url/, `${j.kind} job's stored payload`);
  assertKeyNowhere(w.s, 'after the claims');
  assert.equal(one<{ base_url: string }>(w.s.db, 'SELECT base_url FROM providers').base_url, 'http://127.0.0.1:1234/v1', 'the address is a provider setting; the key is not');
});

test('the address alone, or the key alone, is sent as it is; with neither, no connection is sent', (t) => {
  const w = world({ baseUrl: null }); t.after(w.s.close);
  assert.equal('connection' in w.claim()!, false, 'no address and no key: nothing to send');
  const v = world({ baseUrl: '  ' }); t.after(v.s.close);
  v.keepKey();
  assert.deepEqual(v.claim()!.connection, { api_key: KEY }, 'a key with no address');
  const x = world({ baseUrl: 'http://127.0.0.1:1234/v1' }); t.after(x.s.close);
  assert.deepEqual(x.claim()!.connection, { base_url: 'http://127.0.0.1:1234/v1' }, 'an address with no key (a local server)');
});

test('a Claude Code job, a job with no person, and a job whose provider is not the one it names carry no connection', (t) => {
  // The key file holds the key of an OpenAI-compatible provider; none of these jobs is for it.
  const code = world({ kind: 'claude-code', baseUrl: null }); t.after(code.s.close);
  code.keepKey('some-other-provider');
  const claudeBuild = code.claim()!;
  assert.equal(claudeBuild.payload.kind, 'build');
  assert.equal('connection' in claudeBuild, false);
  code.finish(claudeBuild, { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] });
  const claudeChecks = code.claim()!;
  assert.equal(claudeChecks.payload.kind, 'checks');
  assert.equal('connection' in claudeChecks, false);
  code.finish(claudeChecks, { outcome: 'passed' });
  const claudeReview = code.claim()!;
  assert.equal(claudeReview.payload.kind, 'review');
  assert.equal('connection' in claudeReview, false);

  const nobody = world({ kind: null }); t.after(nobody.s.close);
  nobody.keepKey();
  const solo = nobody.claim()!;
  assert.equal(solo.payload.kind, 'build');
  assert.equal('connection' in solo, false);
  nobody.finish(solo, { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] });
  nobody.finish(nobody.claim()!, { outcome: 'passed' });
  const soloReview = nobody.claim()!;
  assert.equal(soloReview.payload.kind, 'review');
  assert.equal('connection' in soloReview, false);

  // A job that names another kind than the person's provider gets nothing, whatever that provider holds.
  const mixed = world({ baseUrl: 'http://127.0.0.1:1234/v1' }); t.after(mixed.s.close);
  mixed.keepKey();
  mixed.toReview();
  mixed.s.db.prepare("UPDATE jobs SET payload = json_set(json_remove(payload, '$.person_id'), '$.role.provider_kind', 'claude-code') WHERE kind='review'").run();
  const other = mixed.claim()!;
  assert.equal(other.payload.kind, 'review');
  assert.equal('connection' in other, false);
});

test('a missing, unreadable or malformed secrets.json does not stop claiming, and nothing is said about its contents', (t) => {
  const said: string[] = [];
  const spied = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const originals = spied.map((m) => console[m]);
  for (const m of spied) console[m] = (...args: unknown[]) => { said.push(args.map(String).join(' ')); };
  t.after(() => { spied.forEach((m, i) => { console[m] = originals[i]; }); });

  const SECRET_TEXT = 'my-private-sentence-in-a-broken-file';
  const files: [string, (w: ReturnType<typeof world>) => void][] = [
    ['missing', () => {}],
    ['not JSON', (w) => w.keep(`{ "providers": ${SECRET_TEXT}`)],
    ['empty', (w) => w.keep('')],
    ['not an object', (w) => w.keep(JSON.stringify([SECRET_TEXT]))],
    ['providers is a list', (w) => w.keep(JSON.stringify({ providers: [KEY] }))],
    ['the provider is a text', (w) => w.keep(JSON.stringify({ providers: { pv1: KEY } }))],
    ['the key is a number', (w) => w.keep(JSON.stringify({ providers: { pv1: { api_key: 12345678 } } }))],
    ['the key is empty', (w) => w.keep(JSON.stringify({ providers: { pv1: { api_key: '   ' } } }))],
    ['another provider only', (w) => w.keep(JSON.stringify({ providers: { other: { api_key: KEY } } }))],
    ['a folder where the file should be', (w) => mkdirSync(w.keysFile)],
  ];
  for (const [what, make] of files) {
    const w = world({ baseUrl: 'http://127.0.0.1:1234/v1' });
    try {
      make(w);
      const job = w.claim();
      assert.ok(job, `${what}: the job was still handed out`);
      assert.deepEqual(job.connection, { base_url: 'http://127.0.0.1:1234/v1' }, `${what}: the address is sent, with no key`);
    } finally { w.s.close(); }
  }
  assert.deepEqual(said, [], 'nothing was written to a log');
});

test('providerKey reads one key from the file shaped as the data folder keeps it', (t) => {
  const dir = tempDir('vibmngr-keys-'); t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(providerKey(dir, 'pv1'), undefined, 'no file');
  writeFileSync(join(dir, 'secrets.json'), JSON.stringify({ providers: { pv1: { api_key: ` ${KEY}\n` }, pv2: { api_key: 'other-key-value' } } }), { mode: 0o600 });
  assert.equal(providerKey(dir, 'pv1'), KEY);
  assert.equal(providerKey(dir, 'pv2'), 'other-key-value');
  assert.equal(providerKey(dir, 'pv3'), undefined);
  assert.equal(providerKey(dir, '__proto__'), undefined);
  assert.equal(providerKey(dir, 'constructor'), undefined);
  assert.equal(providerKey('', 'pv1'), undefined, 'an engine with no data folder keeps no key, and does not look in the current folder');
});

/** The same world, with the server on a port, a joined runner and a pushed commit: the review is next. */
async function runnerWorld(reply?: Reply) {
  const provider = await fakeProvider(reply);
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const head = pushCommit(remote.remote, { 'built.txt': 'built\n' }, 'Add built.txt');
  const w = world({ baseUrl: provider.url, repo: remote.remote });
  w.keepKey();
  const http = serve({ fetch: w.s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => http.once('listening', done));
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(http.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), name: 'Test laptop', pollMs: 20,
    adapters: registryOf([createOpenAiCompatAdapter({ models: [] })]),
    sandbox: { available: () => false, allowUnsandboxed: true }, // the sandbox has its own tests, and not every machine can start one
  };
  await joinServer(config, createJoinCode(w.s.db).code);
  const joined = one<{ id: string }>(w.s.db, "SELECT id FROM machines WHERE name='Test laptop'").id;
  // The runner is the machine the project runs on; the build and the tests are taken as the engine would hand them out.
  w.s.db.prepare('UPDATE projects SET machine_id=?').run(joined);
  const claim = () => claimWork(w.ctx, joined, SLOTS);
  const build = claim()!;
  finishWork(w.ctx, joined, build.id, { result: { outcome: 'ok', head_sha: head, base_sha: remote.seed, files_changed: ['built.txt'] } });
  finishWork(w.ctx, joined, claim()!.id, { result: { outcome: 'passed' } });
  const runner = new Runner(config);
  const close = async () => {
    await runner.stop();
    (http as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => http.close(() => done()));
    provider.close(); remote.close(); rmSync(home, { recursive: true, force: true }); w.s.close();
  };
  return { w, provider, runner, close };
}

test('the runner uses the address and key it was sent: the provider receives the key, and no row, log, event or result holds it', async (t) => {
  // The model repeats the key in its own summary: it is hidden there too.
  const r = await runnerWorld(() => ({ status: 200, body: { choices: [{ message: { content: JSON.stringify({ pass: true, summary: `Fine. I was given ${KEY} for this.`, findings: [] }) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } }));
  t.after(r.close);

  assert.equal(await r.runner.runOnce(), true, 'the runner took the review');
  assert.deepEqual(r.provider.seen, [{ url: '/v1/chat/completions', authorization: `Bearer ${KEY}`, model: 'local-model' }]);

  const review = one<any>(r.w.s.db, "SELECT * FROM jobs WHERE kind='review'");
  assert.equal(review.state, 'done');
  assert.equal(JSON.parse(review.result).verdict.pass, true);
  assert.match(JSON.parse(review.result).verdict.summary, /^Fine\. I was given .* for this\.$/);
  assert.equal(all(r.w.s.db, 'SELECT 1 FROM model_runs WHERE role=?', 'review').length, 1, 'the run was reported');
  assertKeyNowhere(r.w.s, 'after the review');
  assert.match(readFileSync(join(r.w.s.dir, 'logs', review.id, 'job.log'), 'utf8'), /asking local-model at 127\.0\.0\.1/, 'the job log exists and says what was asked');
});

test('when the provider echoes the key in an error, it is hidden in the log, the events and the result', async (t) => {
  let echoed = false;
  const r = await runnerWorld(() => { echoed = true; return { status: 500, body: { error: { message: `upstream rejected ${KEY} on this call` } } }; });
  t.after(r.close);

  assert.equal(await r.runner.runOnce(), true);
  assert.equal(echoed, true, 'the provider did echo the key');
  assert.equal(r.provider.seen[0].authorization, `Bearer ${KEY}`);
  const review = one<any>(r.w.s.db, "SELECT * FROM jobs WHERE kind='review'");
  const result = JSON.parse(review.result);
  assert.notEqual(result.outcome, 'ok');
  assert.match(String(result.detail), /upstream rejected .* on this call/, 'the provider\'s own words are kept');
  assertKeyNowhere(r.w.s, 'after the failed review');
});
