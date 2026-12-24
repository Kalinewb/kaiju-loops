// The server judges a change by the paths of its changed files, such as whether it touches a sensitive area. So a key
// shorter than 8 characters, such as the word 'auth' for a local AI server, must not change them. And no key, however
// long, may rename a field of the runner's own: the server would refuse the whole report. Every value here is made up.
// No model and no network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { hideEvents, hideResult } from '../runner/hide-report.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { assessAttempt } from '../server/engine/payload.ts';
import { parseEvent, parseResult } from '../shared/runner-api.ts';
import type { JobPayload, JobResult, RunnerEvent } from '../shared/runner-api.ts';
import { BISECT_CODES } from '../shared/words.ts';
import { one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

/**
 * A real server and runner: a project whose sensitive area is `auth/**`, and one build that changes `auth/login.ts` with a
 * provider whose key is `jobKey`. Returns the stored paths and how the server judges the change by them.
 */
async function build(t: TestContext, jobKey: string) {
  const s = setup();
  const home = tempDir('vibmngr-runner-home-');
  const remote = makeRemote();
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const net: typeof fetch = async (input, init) => {
    const reply = await fetch(input, init);
    if (!String(input).endsWith('/api/runner/claim') || reply.status !== 200) return reply;
    const claimed = await reply.json() as { job: object | null };
    return Response.json({ ...claimed, job: claimed.job && { ...claimed.job, connection: { api_key: jobKey } } });
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const script = { files: [{ path: 'auth/login.ts', content: 'export const login = 1;\n' }] };
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: `FAKE-SCRIPT: ${JSON.stringify(script)}` });
  s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES ('a1','p1','Sign-in','[\"auth/**\"]',0)").run();
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  assert.equal(await runner.runOnce(), true);
  const files = JSON.parse(one<{ files_changed: string }>(s.db, 'SELECT files_changed FROM attempts').files_changed) as string[];
  return { files, assessed: assessAttempt(s.db, 'N-1', files) };
}

test("with the key 'auth' a change to auth/login.ts keeps its path and is judged as touching the sensitive area", async (t) => {
  const short = await build(t, 'auth');
  const long = await build(t, 'zq8-made-up-key');
  assert.deepEqual(short.files, ['auth/login.ts']);
  assert.equal(short.assessed.hits.length, 1);
  assert.equal(short.assessed.raised, true);
  assert.deepEqual(short.assessed, long.assessed);
});

/** A text shorter than 4 characters can hold no key that is hidden. */
const X = 'XY';
const SHA = '0123456789abcdef'.repeat(2);
const FAILED = { cmd: X, exit: 1, output_tail: X };

const RESULTS: [JobPayload['kind'], JobResult][] = [
  ['build', { outcome: 'ok', head_sha: SHA, base_sha: SHA, files_changed: [X], resumed: true }],
  ['build', { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: 1, tech: X }, detail: X }],
  ['build', { outcome: 'needs_you', files_changed: [], question: X }],
  ['checks', { outcome: 'blocked', blocks: [{ rule: 'uncommitted', path: X, tech: X }] }],
  ['checks', { outcome: 'could_not_run', detail: X, stopped: true }],
  ['checks', { outcome: 'failed', failed: FAILED }],
  ['review', { outcome: 'ok', verdict: { pass: false, blocking: 1, summary: X, findings: [{ severity: 'blocking', text: X, path: X }] } }],
  ['review', { outcome: 'limit', limit: { window: 'week', resets_at: 1, tech: X } }],
  ['review', { outcome: 'error', detail: X, stopped: true }],
  ['merge', { outcome: 'merged', sha: SHA, files: [X], base: X }],
  ['batch', { outcome: 'red', failures: [{ cmd: X, expect: X, exit: 1 }] }],
  ['bisect', { outcome: 'done', culprit: 'N-1', revert_sha: SHA, suspects: ['N-1'], outcomes: [{ code: BISECT_CODES[0]!, tech: X }], failed: FAILED }],
  ['deploy', { outcome: 'done', state: { n: 1 }, outcomes: [{ code: 'deploy_sent', tech: X, plain: X }] }],
  ['role', { outcome: 'ok', answer: { n: 1 } }],
];

const EVENTS: RunnerEvent[] = [
  { id: 'e-1', kind: 'model_run', data: {
    role: 'build', provider_kind: X, model_id: X, effort: X, started_at: 1, ended_at: 2, cost_usd: null, cost_estimated: false,
    tokens_in: 1, tokens_out: 2, tokens_cache: null, state: 'ok', limits: [{ window: 'week', used_pct: 2, resets_at: 3 }],
  } },
  { id: 'e-2', kind: 'check_run', data: { layer: 'own', cmd: X, tree_sha: SHA, exit: 0, ok: true, cached: false, flaky: false, queued_ms: null, duration_ms: 1 } },
  { id: 'e-3', kind: 'progress', data: { text: X } },
];

/** Every field name in a value, at every depth. */
const names = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.flatMap(names);
  return v && typeof v === 'object' ? Object.entries(v).flatMap(([name, x]) => [name, ...names(x)]) : [];
};

// A role's answer and a deploy's state hold one name, 'n', which is too short to be any key here.
const KEYS = [...new Set(['findings', 'outcomes', 'suspects', 'head_sha', 'tokens_in', 'files_changed', ...names(RESULTS.map(([, r]) => r)), ...names(EVENTS)])]
  .filter((name) => name.length >= 4);

test('a key that is a field name of the runner leaves every report readable, with its own values', () => {
  for (const key of KEYS) {
    for (const [kind, result] of RESULTS) {
      const given = structuredClone(result);
      const hidden = hideResult(kind, result, [key]);
      assert.deepEqual(hidden, given, `${kind}, ${key}`);
      assert.deepEqual(result, given);
      assert.equal(parseResult(kind, hidden).ok, true, `${kind}, ${key}`);
    }
    const given = structuredClone(EVENTS);
    const hidden = hideEvents(EVENTS, [key]);
    assert.deepEqual(hidden, given, key);
    assert.deepEqual(EVENTS, given);
    for (const event of hidden) assert.equal(parseEvent(event).ok, true, `${event.kind}, ${key}`);
  }
});

test('a long key in the path of a changed file is hidden, a short one is not, and the text beside the paths hides both', () => {
  const long = 'zq8-made-up-key';
  const given: JobResult = {
    outcome: 'needs_you', files_changed: ['auth/login.ts', `keys/${long}/a.ts`], question: `is auth or ${long} right?`,
    detail: 'auth/login.ts failed', limit: { window: 'auth', tech: `said ${long}` },
  };
  const before = structuredClone(given);
  assert.deepEqual(hideResult('build', given, ['auth', long]), {
    outcome: 'needs_you', files_changed: ['auth/login.ts', 'keys/***/a.ts'], question: 'is *** or *** right?',
    detail: '***/login.ts failed', limit: { window: '***', tech: 'said ***' },
  });
  assert.deepEqual(given, before);
});

test("names from a model or a deploy's state are still hidden, and the given values are left as they were", () => {
  const key = 'zq8-made-up-key';
  const role: JobResult = { outcome: 'ok', answer: { [key]: [{ [`the ${key}`]: key }] } };
  const deploy: JobResult = { outcome: 'done', state: { [key]: key }, outcomes: [] };
  // A reviewer's model can add fields to a finding; the runner passes them on.
  const finding = { severity: 'blocking', text: key, [key]: 1, extra: { [key]: key } };
  const review = { outcome: 'ok', verdict: { pass: false, blocking: 1, summary: '', findings: [finding] } } as JobResult;
  const before = structuredClone([role, deploy, review]);
  assert.deepEqual(hideResult('role', role, [key]), { outcome: 'ok', answer: { '***': [{ 'the ***': '***' }] } });
  assert.deepEqual(hideResult('deploy', deploy, [key]), { outcome: 'done', state: { '***': '***' }, outcomes: [] });
  assert.deepEqual(hideResult('review', review, [key]), {
    outcome: 'ok', verdict: { pass: false, blocking: 1, summary: '', findings: [{ severity: 'blocking', text: '***', '***': 1, extra: { '***': '***' } }] },
  });
  assert.deepEqual([role, deploy, review], before);
});
