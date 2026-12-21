// The runner's log offset moves only by the bytes the server took (or the spool kept), so a refused piece leaves no gap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { ApiError, RunnerClient } from '../runner/client.ts';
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
import { rmSync, existsSync } from 'node:fs';

function client(fetchFn: typeof fetch) {
  const spoolDir = join(mkdtempSync(join(tmpdir(), 'offsets-')), 'spool');
  return { spoolDir, client: new RunnerClient({ baseUrl: 'http://s', token: 't', spoolDir, fetch: fetchFn }) };
}
const ok = () => new Response(JSON.stringify({ ok: true, size: 0 }), { status: 200 });

test('a second piece refused with 413 reports exactly the first piece as taken', async () => {
  let n = 0;
  const c = client((async () => (++n === 2 ? new Response(JSON.stringify({ error: 'too big' }), { status: 413 }) : ok())) as unknown as typeof fetch);
  const text = 'abcdefghi\n'.repeat(262144); // 2.5 MiB
  const err = await c.client.log('j', 0, text).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof ApiError, 'the refusal is still thrown, to be printed');
  assert.equal(err.status, 413);
  assert.equal(err.taken, MAX_LOG_CHUNK, 'the count of taken bytes is on the error');
  assert.equal(n, 2, 'the third piece is not sent');
});

test('all pieces taken returns the full byte length, counting bytes not characters', async () => {
  const c = client((async () => ok()) as unknown as typeof fetch);
  const text = 'é😀'.repeat(400000) + 'end\n';
  const bytes = Buffer.byteLength(text);
  assert.ok(bytes > text.length && bytes > MAX_LOG_CHUNK);
  assert.equal(await c.client.log('j', 0, text), bytes);
  assert.equal(await c.client.log('j', 0, ''), 0);
  assert.equal(await c.client.log('j', 0, 'héllo\n'), 7);
});

test('when the server is unreachable the pieces are kept in the spool and counted as taken', async () => {
  const c = client((async () => { throw new Error('offline'); }) as unknown as typeof fetch);
  const text = 'x'.repeat(MAX_LOG_CHUNK * 2 + 5);
  assert.equal(await c.client.log('j', 0, text), text.length);
  assert.equal(c.client.pending(), 3);
});

test('through execute, a cut-short first flush leaves the next log text at the offset the server holds', async (t) => {
  const first = 'a'.repeat(MAX_LOG_CHUNK * 2 + 10); // three pieces; the second is refused
  const adapter = { ...fakeAdapter, async run(run: { log(t: string): void }): Promise<RoleResult> {
    run.log(first);
    await new Promise((r) => setTimeout(r, 50)); // the first flush finishes before the next text
    run.log('next text\n');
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
      if (offsets.length === 2) return new Response(JSON.stringify({ error: 'too big' }), { status: 413 });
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
  const errors: string[] = [];
  const orig = console.error; console.error = (...a: unknown[]) => { errors.push(a.join(' ')); };
  try { assert.equal(await runner.runOnce(), true); } finally { console.error = orig; }
  assert.deepEqual(offsets, [0, MAX_LOG_CHUNK, MAX_LOG_CHUNK], 'the next text starts where the server stopped, not past it');
  assert.ok(errors.some((e) => /log:/.test(e)), 'the refusal is still printed');
  const job = one<{ id: string }>(s.db, 'SELECT id FROM jobs');
  const file = join(s.dir, 'logs', job.id, 'job.log');
  assert.ok(existsSync(file));
  assert.ok(readFileSync(file, 'utf8').endsWith('next text\n'), 'the server holds the later text');
});
