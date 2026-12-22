import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFromArgs, joinServer } from '../runner/index.ts';
import { words } from '../shared/words.ts';

const CODE = 'JOIN-SECRET-4711';
const SERVER = 'http://example.test:3210';

test('a server that does not answer gives plain words with the address and the next step', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'join-words-'));
  const { config } = configFromArgs(['--server', SERVER, '--token-file', join(dir, 'token')], {});
  config.fetch = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  await assert.rejects(() => joinServer(config, CODE), (e: Error) => {
    assert.ok(e.message.includes(SERVER));
    assert.ok(e.message.includes('Add a machine'));
    assert.ok(!e.message.includes('fetch failed'));
    assert.ok(!e.message.includes(CODE));
    return true;
  });
});

test('a wrong code keeps the server\'s own plain words', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'join-words-'));
  const plain = words('runner_join_wrong_code').plain;
  const { config } = configFromArgs(['--server', SERVER, '--token-file', join(dir, 'token')], {});
  config.fetch = (async () => new Response(JSON.stringify({ error: plain }), { status: 401, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  await assert.rejects(() => joinServer(config, CODE), (e: Error) => { assert.equal(e.message, plain); return true; });
});

test('a token that cannot be saved says so, without the token or the code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'join-words-'));
  const tokenFile = join(dir, 'token');
  mkdirSync(tokenFile);
  let calls = 0;
  const { config } = configFromArgs(['--server', SERVER, '--token-file', tokenFile], {});
  config.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ token: 'secret-machine-token', machine_id: 'm1' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  await assert.rejects(() => joinServer(config, CODE), (e: Error) => {
    assert.ok(e.message.includes(tokenFile));
    assert.ok(e.message.includes('Add a machine'));
    assert.ok(!e.message.includes('secret-machine-token'));
    assert.ok(!e.message.includes(CODE));
    return true;
  });
  assert.equal(calls, 1);
});
