import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFromArgs, joinServer } from '../runner/index.ts';

const CODE = 'JOIN-SECRET-4711';
const countingFetch = () => {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ token: 'machine-token', machine_id: 'm1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, f };
};

test('a folder that cannot be made stops the join before the code is sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'join-folder-'));
  const file = join(dir, 'plain-file');
  writeFileSync(file, 'x');
  const tokenFile = join(file, 'sub', 'token');
  const { calls, f } = countingFetch();
  const { config } = configFromArgs(['--server', 'http://example.test', '--token-file', tokenFile], {});
  config.fetch = f;
  await assert.rejects(() => joinServer(config, CODE), (e: Error) => {
    assert.match(e.message, /--home/);
    assert.match(e.message, /VIBMNGR_RUNNER_HOME/);
    assert.ok(e.message.includes(join(file, 'sub')));
    assert.ok(!e.message.includes(CODE));
    return true;
  });
  assert.equal(calls.length, 0);
});

test('a writable folder joins once and keeps the token private', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'join-folder-'));
  const tokenFile = join(dir, 'sub', 'token');
  const { calls, f } = countingFetch();
  const { config } = configFromArgs(['--server', 'http://example.test', '--token-file', tokenFile], {});
  config.fetch = f;
  await joinServer(config, CODE);
  assert.equal(calls.length, 1);
  assert.equal(readFileSync(tokenFile, 'utf8').trim(), 'machine-token');
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
});
