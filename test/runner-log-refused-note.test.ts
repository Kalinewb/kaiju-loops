// A piece of a job's log the server refuses for good leaves one plain note in its place, and the job still finishes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { words, WORD_CODES } from '../shared/words.ts';
import { MAX_LOG_CHUNK } from '../shared/runner-api.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult } from '../runner/adapters/types.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOTE = words('log_part_refused').plain;

/**
 * Takes this computer's secrets out of the environment until the test ends. The log hider holds back the end of a piece
 * that could begin one, so a secret starting with the filler's character would move that character behind the note.
 */
function withoutMachineSecrets(t: test.TestContext) {
  const saved = Object.entries(process.env).filter(([name]) => /^(ANTHROPIC|CLAUDE)_|^(https?|all)_proxy$/i.test(name));
  for (const [name] of saved) delete process.env[name];
  t.after(() => { Object.assign(process.env, Object.fromEntries(saved)); });
}

async function runWith(t: test.TestContext, refuse: number[]) {
  withoutMachineSecrets(t);
  const first = 'a'.repeat(MAX_LOG_CHUNK * 2 + 10); // three pieces; the second is refused
  const adapter = { ...fakeAdapter, async run(run: { log(t: string): void }): Promise<RoleResult> {
    run.log(first);
    return { state: 'error', text: 'done', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
  } } as typeof fakeAdapter;
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const offsets: number[] = [];
  const net: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/log')) {
      offsets.push(Number(u.searchParams.get('offset')));
      if (refuse.includes(offsets.length)) return new Response(JSON.stringify({ error: 'too big' }), { status: 413 });
    }
    return fetch(input, init);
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
  const orig = console.error; console.error = () => undefined;
  try { assert.equal(await runner.runOnce(), true); } finally { console.error = orig; }
  const job = one<{ id: string; state: string }>(s.db, 'SELECT id, state FROM jobs');
  const file = join(s.dir, 'logs', job.id, 'job.log');
  assert.ok(existsSync(file));
  return { offsets, log: readFileSync(file, 'utf8'), state: job.state };
}

test('a refused second piece leaves the first piece and one plain note, with contiguous offsets, and the job finishes', async (t) => {
  const r = await runWith(t, [2]);
  assert.equal(r.log.length, MAX_LOG_CHUNK + NOTE.length + 1, 'no hole: the first piece, then the note');
  assert.ok(r.log.endsWith('a'.repeat(100) + NOTE + '\n'), 'the note follows the first piece directly');
  assert.deepEqual(r.offsets, [0, MAX_LOG_CHUNK, MAX_LOG_CHUNK], 'the note goes in at the offset the server holds');
  assert.notEqual(r.state, 'leased', 'the job finished');
});

test('when the note is refused too, the job finishes and the note is not sent again', async (t) => {
  const r = await runWith(t, [2, 3]);
  assert.equal(r.log.length, MAX_LOG_CHUNK);
  assert.ok(!r.log.includes(NOTE));
  assert.deepEqual(r.offsets, [0, MAX_LOG_CHUNK, MAX_LOG_CHUNK], 'the note was tried once');
  assert.notEqual(r.state, 'leased', 'the job finished');
});

test('the refused-log note has both wordings in the words table', () => {
  assert.ok(WORD_CODES.includes('log_part_refused'));
  const w = words('log_part_refused');
  assert.ok(w.tech.trim().length > 0);
  assert.ok(w.plain.trim().length > 0);
  assert.equal(NOTE, w.plain);
});
