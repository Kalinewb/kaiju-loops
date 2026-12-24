// A local AI server takes any word as its key. The runner's own field names, such as 'tokens_in' or 'head_sha', must
// arrive as they are even when such a word stands in them: only a secret of 8 or more characters is hidden in a name,
// while values hide every secret as before. Every value here is made up. No model and no network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { redactDeep } from '../runner/hide-secrets.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const SEVEN = 'zq7-mad';
const EIGHT = 'zq8-made';

test('a secret of 4 to 7 characters stays in a field name and is hidden in the value beside it', () => {
  for (const secret of ['head', 'token', SEVEN]) {
    const name = `the ${secret} field`;
    assert.deepEqual(redactDeep({ [name]: `said ${secret}` }, [secret]), { [name]: 'said ***' }, secret);
    assert.deepEqual(redactDeep({ list: [{ [name]: { [secret]: [secret, 2] } }] }, [secret]),
      { list: [{ [name]: { [secret]: ['***', 2] } }] }, secret);
  }
});

test('a secret of 8 characters is hidden in a field name and in the value', () => {
  assert.deepEqual(redactDeep({ [`the ${EIGHT} field`]: `said ${EIGHT}` }, [EIGHT]), { 'the *** field': 'said ***' });
  assert.deepEqual(redactDeep({ list: [{ [EIGHT]: { [EIGHT]: [EIGHT] } }] }, [EIGHT]), { list: [{ '***': { '***': ['***'] } }] });
});

test('a long and a short secret together: only the long one is hidden in a name', () => {
  assert.deepEqual(redactDeep({ [`head ${EIGHT}`]: `head ${EIGHT}` }, ['head', EIGHT]), { 'head ***': '*** ***' });
});

// Through a real runner and server.

/** A project with one task and a runner whose every claimed job comes with `jobKey`, as a job of a connected provider does. */
async function world(t: TestContext, adapter: ProviderAdapter, jobKey: string, stage = 'ready') {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** What the runner sent when it ended a job. */
  const finished: string[] = [];
  const net: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/finish')) finished.push(String(init?.body));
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
  s.db.prepare('UPDATE tasks SET stage=?').run(stage);
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  return { runner, db: s.db, finished };
}

test("with the key 'token' the model run of a build is stored with its numbers of tokens", async (t) => {
  const w = await world(t, fakeAdapter, 'token');
  assert.equal(await w.runner.runOnce(), true);
  assert.deepEqual(all(w.db, 'SELECT tokens_in, tokens_out, tokens_cache FROM model_runs').map((r) => ({ ...r as object })),
    [{ tokens_in: 1200, tokens_out: 340, tokens_cache: 80 }]);
});

test("with the key 'head' a build is taken in with its commit and its task goes on to the tests", async (t) => {
  const w = await world(t, fakeAdapter, 'head');
  assert.equal(await w.runner.runOnce(), true);
  assert.match(one<{ head_sha: string | null }>(w.db, 'SELECT head_sha FROM attempts').head_sha ?? '', /^[0-9a-f]{40}$/);
  assert.deepEqual(all<{ kind: string }>(w.db, "SELECT kind FROM jobs WHERE state='queued'").map((j) => j.kind), ['checks']);
});

test('a longer key that an outside answer uses as a field name still arrives hidden', async (t) => {
  const key = ['made', 'up', 'key', '1234'].join('-');
  // A task that is still being sorted gets a job whose whole answer goes to the server, its field names as they came.
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(run) { return { ...await fakeAdapter.run(run), structured: { [key]: 'read' } }; },
  };
  const w = await world(t, adapter, key, 'triage');
  assert.equal(await w.runner.runOnce(), true);
  assert.equal(w.finished.length, 1);
  assert.deepEqual(JSON.parse(w.finished[0]!).result.answer, { '***': 'read' });
  assert.ok(!w.finished[0]!.includes(key));
});
