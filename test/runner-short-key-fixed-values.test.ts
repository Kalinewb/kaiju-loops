// A local AI server takes any word as its key. The words, ids and commits in a job's report that are the runner's or the
// server's own, such as the event kind 'model_run' or a commit id, must arrive as they are even when such a word stands
// in them: the server refuses a report without them, and the work is lost. Every other text hides the key, except that a
// key shorter than 8 characters stays in paths, such as those of the files a build changed or a finding names.
// Every value here is made up. No model and no network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { hideEvents, hideResult } from '../runner/hide-report.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { parseEvent, parseResult } from '../shared/runner-api.ts';
import type { JobPayload, JobResult, ReviewResult, RunnerEvent } from '../shared/runner-api.ts';
import { BISECT_CODES } from '../shared/words.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

// Through a real runner and server.

type Remote = ReturnType<typeof makeRemote>;

/** A project with one task and a runner whose every claimed job comes with `jobKey`, as a job of a connected provider does. */
async function world(t: TestContext, adapter: ProviderAdapter, jobKey: string, remote: Remote = makeRemote()) {
  const s = setup();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** The results the runner sent when it ended a job. */
  const results: { outcome: string }[] = [];
  const net: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/finish')) results.push(JSON.parse(String(init?.body)).result);
    const reply = await fetch(input, init);
    if (!String(input).endsWith('/api/runner/claim') || reply.status !== 200) return reply;
    const claimed = await reply.json() as { job: object | null };
    return Response.json({ ...claimed, job: claimed.job && { ...claimed.job, connection: { api_key: jobKey } } });
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  return { runner, db: s.db, results };
}

test("with the key 'model' the model run of a build is stored", async (t) => {
  const w = await world(t, fakeAdapter, 'model');
  assert.equal(await w.runner.runOnce(), true);
  assert.deepEqual(all(w.db, 'SELECT role, tokens_in, tokens_out FROM model_runs').map((r) => ({ ...r as object })),
    [{ role: 'build', tokens_in: 1200, tokens_out: 340 }]);
});

test("with the key 'error' a build whose provider fails arrives with the outcome 'error' and is recorded as a failed try", async (t) => {
  const failing: ProviderAdapter = {
    ...fakeAdapter,
    async run(): Promise<RoleResult> {
      return { state: 'error', text: 'The provider gave no answer.', usage: { tokensIn: 5, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
    },
  };
  const w = await world(t, failing, 'error');
  assert.equal(await w.runner.runOnce(), true);
  assert.deepEqual(w.results.map((r) => r.outcome), ['error']);
  // An unreadable result would be recorded as a failure of the computer instead.
  assert.deepEqual({ ...one<object>(w.db, 'SELECT outcome, fail_code, counted FROM attempts') }, { outcome: 'checks_failed', fail_code: 'build_failed', counted: 1 });
});

test("with a key taken from the commit's own id the build is taken in and its task goes on to the tests", async (t) => {
  // The commit is made before the job is claimed, so that the key can be cut from its id; the engineer only moves to it.
  const remote = makeRemote();
  const work = tempDir('vibmngr-work-');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  sh(work, 'clone', '-q', remote.remote, '.');
  writeFileSync(join(work, 'built.txt'), 'built\n');
  sh(work, 'add', 'built.txt');
  sh(work, 'commit', '-q', '-m', 'Make built.txt');
  sh(work, 'push', '-q', 'origin', 'HEAD:premade');
  const commit = sh(work, 'rev-parse', 'HEAD');
  const moving: ProviderAdapter = {
    ...fakeAdapter,
    async run(run): Promise<RoleResult> {
      sh(run.cwd, 'fetch', '-q', remote.remote, 'premade');
      sh(run.cwd, 'reset', '-q', '--hard', commit);
      return { state: 'ok', text: 'Done.', usage: { tokensIn: 5, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
    },
  };
  const w = await world(t, moving, commit.slice(0, 4), remote);
  assert.equal(await w.runner.runOnce(), true);
  assert.equal(one<{ head_sha: string | null }>(w.db, 'SELECT head_sha FROM attempts').head_sha, commit);
  assert.deepEqual(all<{ kind: string }>(w.db, "SELECT kind FROM jobs WHERE state='queued'").map((j) => j.kind), ['checks']);
});

// The two functions, on one report of each shape.

/** A text shorter than 4 characters can hold no key that is hidden, so a sample changes only where a fixed value does. */
const X = 'XY';
const HEAD = `beefcafe${'0123456789abcdef'.repeat(2)}`;
const EVENT_ID = 'beef0000-0000-4000-8000-00000000cafe';

/** The fixed words of the reports, pieces of the ids and commits, and keys of 8 or more characters that are such words. */
const WORDS = [
  'pass', 'passed', 'fail', 'failed', 'model', 'model_run', 'build', 'review', 'block', 'blocked', 'follow', 'follow_up',
  'week', 'five', 'five_hour', 'hour', 'could', 'could_not_run', 'done', 'error', 'limit', 'budget', 'merge', 'merged', 'green',
  'deploy', 'deploy_sent', 'sent', 'revert', 'suite', 'check', 'check_run', 'progress', 'affected', 'commit', 'uncommitted',
  'beef', 'cafe', 'beefcafe', '0000', '0123', 'N-12', '12345',
];

const RESULTS: [JobPayload['kind'], JobResult][] = [
  ['build', { outcome: 'ok', head_sha: HEAD, base_sha: HEAD, files_changed: [X], resumed: true }],
  ['build', { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: 1, tech: X }, detail: X }],
  ['build', { outcome: 'error', files_changed: [], detail: X }],
  ['checks', { outcome: 'blocked', blocks: [{ rule: 'uncommitted', path: X, tech: X }] }],
  ['checks', { outcome: 'could_not_run', detail: X, stopped: true }],
  ['checks', { outcome: 'failed', failed: { cmd: X, exit: 1, output_tail: X } }],
  ['review', { outcome: 'ok', verdict: { pass: false, blocking: 1, summary: X, findings: [{ severity: 'blocking', text: X, path: X }, { severity: 'follow_up', text: X }] } }],
  ['review', { outcome: 'limit', limit: { window: 'week', tech: X } }],
  ['merge', { outcome: 'merged', sha: HEAD }],
  ['batch', { outcome: 'red', failures: [{ cmd: X, expect: X, exit: 1 }] }],
  ['bisect', { outcome: 'done', culprit: 'N-12345', revert_sha: HEAD, suspects: ['N-12345', 'N-12346'], outcomes: [{ code: BISECT_CODES[0]!, tech: X }] }],
  ['deploy', { outcome: 'done', state: { n: 1 }, outcomes: [{ code: 'deploy_sent', tech: X, plain: X }] }],
  ['role', { outcome: 'ok', answer: { n: 1 } }],
  ['role', { outcome: 'limit', limit: { window: 'week', tech: X } }],
];

const EVENTS: RunnerEvent[] = [
  { id: EVENT_ID, kind: 'model_run', data: {
    role: 'build', provider_kind: X, model_id: X, effort: X, started_at: 1, ended_at: 2, cost_usd: null, cost_estimated: false,
    tokens_in: 1, tokens_out: 2, tokens_cache: null, state: 'budget', limits: [{ window: 'five_hour', used_pct: 1 }, { window: 'week', used_pct: 2 }],
  } },
  { id: EVENT_ID, kind: 'check_run', data: { layer: 'affected', cmd: X, tree_sha: HEAD, exit: 0, ok: true, cached: false, flaky: false, queued_ms: null, duration_ms: 1 } },
  { id: EVENT_ID, kind: 'progress', data: { text: X } },
];

test('a result of every kind keeps its fixed words, ids and commits, and is accepted by the server', () => {
  for (const word of WORDS) {
    for (const [kind, result] of RESULTS) {
      const given = structuredClone(result);
      const hidden = hideResult(kind, result, [word]);
      assert.deepEqual(hidden, given, `${kind}, ${word}`);
      assert.deepEqual(result, given);
      assert.equal(parseResult(kind, hidden).ok, true, `${kind}, ${word}`);
    }
  }
});

test('an event of every kind keeps its fixed words, id and commit, and is accepted by the server', () => {
  for (const word of WORDS) {
    const given = structuredClone(EVENTS);
    const hidden = hideEvents(EVENTS, [word]);
    assert.deepEqual(hidden, given, word);
    assert.deepEqual(EVENTS, given);
    for (const event of hidden) assert.equal(parseEvent(event).ok, true, `${event.kind}, ${word}`);
  }
});

test("with the key 'blocking' a finding keeps its severity", () => {
  // Only the severities are looked at: the server counts the blocking findings itself.
  const [kind, result] = RESULTS.find(([k]) => k === 'review')!;
  const parsed = parseResult(kind, hideResult(kind, result, ['blocking']));
  assert.ok(parsed.ok);
  assert.deepEqual((parsed.value as ReviewResult).verdict?.findings.map((f) => f.severity), ['blocking', 'follow_up']);
});

test('the same keys are hidden in the details, outputs, findings, commands and names of the same reports, and in paths when long', () => {
  for (const key of ['pass', 'model', 'follow_up', 'zq8-made']) {
    const said = `the key is ${key}`, gone = 'the key is ***';
    const build = (t: string, path = t): JobResult => ({ outcome: 'needs_you', files_changed: [path], question: t, detail: t, limit: { window: t, tech: t } });
    assert.deepEqual(hideResult('build', build(said), [key]), build(gone, key.length < 8 ? said : gone), key);
    const checks = (t: string, path = t): JobResult => ({ outcome: 'failed', detail: t, failed: { cmd: t, exit: 1, output_tail: t }, blocks: [{ rule: 'uncommitted', path, tech: t }] });
    assert.deepEqual(hideResult('checks', checks(said), [key]), { ...checks(gone, key.length < 8 ? said : gone), failed: { cmd: said, exit: 1, output_tail: gone } }, key);
    const review = (t: string, path = t): JobResult => ({ outcome: 'ok', verdict: { pass: false, blocking: 1, summary: t, findings: [{ severity: 'blocking', text: t, path }] } });
    assert.deepEqual(hideResult('review', review(said), [key]), review(gone, key.length < 8 ? said : gone), key);
    const bisect = (t: string): JobResult => ({ outcome: 'done', culprit: null, revert_sha: null, suspects: [], outcomes: [{ code: 'x', tech: t }], failed: { cmd: t, exit: 1, output_tail: t } });
    assert.deepEqual(hideResult('bisect', bisect(said), [key]), bisect(gone), key);
    const deploy = (t: string): JobResult => ({ outcome: 'done', state: { outcome: t, sha: t }, outcomes: [{ code: 'deploy_done', tech: t, plain: t }] });
    assert.deepEqual(hideResult('deploy', deploy(said), [key]), deploy(gone), key);
    const events = (t: string): RunnerEvent[] => [
      { ...EVENTS[0]!, data: { ...EVENTS[0]!.data, provider_kind: t, model_id: t } },
      { ...EVENTS[1]!, data: { ...EVENTS[1]!.data, cmd: t } },
      { ...EVENTS[2]!, data: { text: t } },
    ] as RunnerEvent[];
    assert.deepEqual(hideEvents(events(said), [key]), events(gone), key);
  }
});

test("a role's answer is hidden whole, also in a field that is called 'outcome' or 'kind'", () => {
  for (const key of ['made', 'made-up-key']) {
    const given: JobResult = { outcome: 'ok', answer: { outcome: `the key is ${key}`, kind: key, head_sha: key } };
    assert.deepEqual(hideResult('role', given, [key]), { outcome: 'ok', answer: { outcome: 'the key is ***', kind: '***', head_sha: '***' } });
    assert.deepEqual(given, { outcome: 'ok', answer: { outcome: `the key is ${key}`, kind: key, head_sha: key } });
  }
});

test('a value that is not of the fixed kind is not put back', () => {
  const build: JobResult = { outcome: 'error', files_changed: [], head_sha: 'beef-not-a-commit', base_sha: 'beef12', limit: { window: 'beef', tech: X } };
  assert.deepEqual(hideResult('build', build, ['beef']), { outcome: 'error', files_changed: [], head_sha: '***-not-a-commit', base_sha: '***12', limit: { window: '***', tech: X } });
  const [run] = hideEvents([{ ...EVENTS[1]!, data: { ...EVENTS[1]!.data, tree_sha: 'beef-not-a-commit' } } as RunnerEvent], ['beef']);
  assert.equal((run!.data as { tree_sha: string }).tree_sha, '***-not-a-commit');
});
