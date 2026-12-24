// Besides a build's changed files, a report names files in three places: the files that clash in a merge, the path of a
// broken rule and the path of a review finding. A key shorter than 8 characters, such as the word 'auth' for a local AI
// server, stays in them, so that the owner and the next engineer know which file is meant. A longer key is hidden, and
// the text beside the paths hides every key. Every value here is made up. No model and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { hideResult } from '../runner/hide-report.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { JobPayload, JobResult } from '../shared/runner-api.ts';
import { one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const SHORT = 'auth';
const LONG = 'zq8-made-up-key';

/** The three results with these clashing files or this path, and `text` in every free text beside them. */
const merge = (files: string[], text: string): JobResult => ({ outcome: 'conflict', files, base: 'main', detail: text });
const checks = (path: string, text: string): JobResult => ({ outcome: 'blocked', detail: text, blocks: [{ rule: 'uncommitted', path, tech: text }] });
const review = (path: string, text: string): JobResult =>
  ({ outcome: 'ok', verdict: { pass: false, blocking: 1, summary: text, findings: [{ severity: 'blocking', text, path }] } });

/** Each result, as given and as expected with the paths and texts changed. */
function assertHidden(keys: string[], given: [string, string], wanted: [string, string]) {
  const reports = ([path, text]: [string, string]): [JobPayload['kind'], JobResult][] =>
    [['merge', merge([path, 'web/a.ts'], text)], ['checks', checks(path, text)], ['review', review(path, text)]];
  const expected = reports(wanted);
  reports(given).forEach(([kind, result], i) => {
    const before = structuredClone(result);
    const hidden = hideResult(kind, result, keys);
    assert.deepEqual(hidden, expected[i]![1], kind);
    assert.deepEqual(result, before, kind);
    assert.equal(parseResult(kind, hidden).ok, true, kind);
  });
}

test('a short key stays in the clashing files, in the path of a broken rule and in that of a finding', () => {
  assertHidden([SHORT], ['auth/login.ts', 'all good'], ['auth/login.ts', 'all good']);
});

test('a long key in the same paths is hidden in all of them', () => {
  assertHidden([LONG], [`${LONG}/login.ts`, 'all good'], ['***/login.ts', 'all good']);
});

test('with both keys only the long one is hidden in the paths, and both in the text beside them', () => {
  assertHidden([SHORT, LONG], [`auth/${LONG}.ts`, `auth and ${LONG}`], ['auth/***.ts', '*** and ***']);
});

test('a field a reviewer added to a finding hides the short key, in its value and, when long, in its name', () => {
  const finding = (added: object) => ({ outcome: 'ok', verdict: { pass: true, blocking: 0, summary: '', findings: [{ severity: 'follow_up', text: 'XY', path: 'auth/a.ts', ...added }] } }) as JobResult;
  assert.deepEqual(hideResult('review', finding({ note: SHORT }), [SHORT]), finding({ note: '***' }));
  // A short key can be a part of an ordinary name, so a name hides only a long one.
  assert.deepEqual(hideResult('review', finding({ auth: SHORT }), [SHORT]), finding({ auth: '***' }));
  assert.deepEqual(hideResult('review', finding({ [LONG]: SHORT }), [SHORT, LONG]), finding({ '***': '***' }));
});

test('a path that is not text, and files that are not a list, are hidden as the rest is and do not throw', () => {
  const odd = (v: unknown) => v as JobResult;
  for (const kind of ['checks', 'review'] as const) {
    const given = kind === 'checks' ? checks(7 as unknown as string, 'XY') : review(7 as unknown as string, 'XY');
    assert.deepEqual(hideResult(kind, given, [SHORT]), given, kind);
  }
  assert.deepEqual(hideResult('merge', odd({ outcome: 'conflict', files: 'auth/a.ts' }), [SHORT]), { outcome: 'conflict', files: '***/a.ts' });
  assert.deepEqual(hideResult('merge', odd({ outcome: 'conflict', files: ['auth/a.ts', 7, { name: SHORT }] }), [SHORT]),
    { outcome: 'conflict', files: ['auth/a.ts', 7, { name: '***' }] });
  assert.deepEqual(hideResult('build', odd({ outcome: 'ok', files_changed: [null, 'auth/a.ts'] }), [SHORT]), { outcome: 'ok', files_changed: [null, 'auth/a.ts'] });
});

test("with the key 'auth' the technical reason of a clash names auth/login.ts", async (t) => {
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
    return Response.json({ ...claimed, job: claimed.job && { ...claimed.job, connection: { api_key: SHORT } } });
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const script = { files: [{ path: 'auth/login.ts', content: 'export const login = 1;\n' }, { path: 'built.txt', content: 'built\n' }] };
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: `FAKE-SCRIPT: ${JSON.stringify(script)}` });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  // The build, its tests and its review; then newer work writes the same file before the merge.
  for (let job = 0; job < 3; job++) assert.equal(await runner.runOnce(), true);
  pushCommit(remote.remote, { 'auth/login.ts': 'export const login = 2;\n' }, 'newer work');
  assert.equal(await runner.runOnce(), true);
  const attempt = one<{ outcome: string; fail_tech: string }>(s.db, 'SELECT outcome, fail_tech FROM attempts WHERE n=1');
  assert.equal(attempt.outcome, 'conflict');
  assert.match(attempt.fail_tech, /merge conflict in auth\/login\.ts against/);
});
