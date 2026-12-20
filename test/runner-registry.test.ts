// The adapters the runner ships with, and what a job does with a provider that can only read. No real Claude Code and
// no network: Claude Code is hidden from the path, and the OpenAI-compatible server is a local one made here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { defaultAdapters, registryOf } from '../runner/adapters/index.ts';
import type { AdapterRegistry } from '../runner/adapters/index.ts';
import { RunnerHome } from '../runner/git.ts';
import { Runner, configFromArgs } from '../runner/index.ts';
import { runBuild, runReview } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { BuildPayload, HelloRequest, ReviewPayload, RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

const jobEnv = (home: string, adapters: AdapterRegistry, over: Partial<JobEnv> = {}): JobEnv => ({
  home: new RunnerHome(home), adapters, defaultAdapter: null, secrets: {}, emit: () => {}, log: () => {},
  signal: new AbortController().signal, now: Date.now, ...over,
});
const base = (repoUrl: string) => ({
  project: { id: 'p1', key: 'N', name: 'Project', repo_url: repoUrl, main_branch: 'main' },
  task: { id: 'N-1', title: 'Add a file', body: 'Add built.txt.', hint: null, checks: [], files: [], allow_test_edits: false },
  attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1/1' },
});
const role = { provider_kind: 'openai-compat', model: 'local-model', tier: 'standard' as const, effort: 'medium' as const };

test('the runner ships with the fake, Claude Code and OpenAI-compatible providers', () => {
  const reg = defaultAdapters();
  assert.deepEqual(reg.kinds().sort(), ['claude-code', 'fake', 'openai-compat']);
  assert.equal(reg.get('claude-code')?.capabilities.edits, true);
  assert.equal(reg.get('openai-compat')?.capabilities.edits, false);
  assert.deepEqual(reg.get('openai-compat')?.models(), [], 'the model comes from the job');
});

test('a build for a provider that can only read ends as a machine problem, without a worktree or a run', async (t) => {
  const home = tempDir('vibmngr-registry-home-'); t.after(() => rmSync(home, { recursive: true, force: true }));
  let runs = 0;
  const reader = defaultAdapters().get('openai-compat')!;
  const adapters = registryOf([{ ...reader, run: (r) => { runs++; return reader.run(r); } }]);
  const events: RunnerEvent[] = [];
  const payload: BuildPayload = { ...base(join(home, 'no-such-repo')), kind: 'build', role, last_failure: null, max_seconds: 30, max_usd: null };
  const res = await runBuild(jobEnv(home, adapters, { emit: (e) => events.push(e) }), payload);
  assert.equal(res.outcome, 'env_failed');
  assert.match(res.detail ?? '', /can only read/);
  assert.deepEqual(res.files_changed, []);
  assert.equal(runs, 0);
  assert.deepEqual(events, [], 'no model run is recorded');
  assert.deepEqual(readdirSync(home), [], 'nothing was cloned or checked out');
});

test('a review still goes to a provider that can only read, with the model the job names', async (t) => {
  const asked: { url?: string; model?: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      asked.push({ url: req.url, model: JSON.parse(body).model });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ pass: true, summary: 'Looks right.', findings: [] }) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const remote = makeRemote();
  const home = tempDir('vibmngr-registry-home-');
  t.after(() => { server.closeAllConnections(); server.close(); remote.close(); rmSync(home, { recursive: true, force: true }); });
  const head = pushCommit(remote.remote, { 'built.txt': 'built\n' }, 'Add built.txt');

  const env = jobEnv(home, defaultAdapters(), { secrets: { OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` } });
  const payload: ReviewPayload = { ...base(remote.remote), kind: 'review', role, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null };
  const res = await runReview(env, payload);
  assert.equal(res.outcome, 'ok', res.detail);
  assert.equal(res.verdict?.pass, true);
  assert.deepEqual(asked, [{ url: '/v1/chat/completions', model: 'local-model' }]);
});

test('saying hello reports every provider with both wordings when Claude Code is missing and no address is set', async (t) => {
  const home = tempDir('vibmngr-registry-home-');
  const path = process.env.PATH;
  process.env.PATH = home; // an empty folder: no `claude` to find
  let hello: HelloRequest | undefined;
  const fakeFetch: typeof fetch = async (_input, init) => {
    hello = JSON.parse(String(init?.body)) as HelloRequest;
    return new Response(JSON.stringify({ discard: [] }), { status: 200 });
  };
  const runner = new Runner({ ...configFromArgs([], { VIBMNGR_SERVER: 'http://server' }).config, home, tokenFile: join(home, 'token'), fetch: fakeFetch });
  t.after(async () => { process.env.PATH = path; await runner.stop(); rmSync(home, { recursive: true, force: true }); });
  await runner.connect();

  const by = new Map(hello!.providers.map((p) => [p.kind, p]));
  assert.deepEqual([...by.keys()].sort(), ['claude-code', 'fake', 'openai-compat']);
  for (const p of by.values()) assert.ok(p.tech.trim() && p.plain.trim(), `${p.kind} has both wordings`);
  assert.equal(by.get('claude-code')!.ok, false);
  assert.equal(by.get('claude-code')!.plain, 'Claude Code is not installed on this machine.');
  assert.equal(by.get('openai-compat')!.ok, false);
  assert.equal(by.get('openai-compat')!.tech, 'OPENAI_BASE_URL is not set');
});
