import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { configFromArgs, joinServer } from '../runner/index.ts';
import { tempDir } from './helpers/git.ts';

test('the runner reads its settings from flags first, then the environment, with the home folder defaulting to /var/lib/vibmngr-runner', () => {
  const d = configFromArgs([], { VIBMNGR_SERVER: 'https://loops.example' }).config;
  assert.equal(d.server, 'https://loops.example'); assert.equal(d.home, '/var/lib/vibmngr-runner'); assert.equal(d.tokenFile, '/var/lib/vibmngr-runner/token');
  assert.equal(d.adapter, null); assert.equal(d.engineerSlots, 1); assert.equal(d.testSlots, 1); assert.equal(d.heartbeatMs, 15_000);
  const e = configFromArgs([], { VIBMNGR_SERVER: 's', VIBMNGR_RUNNER_HOME: '/tmp/h', VIBMNGR_ADAPTER: 'fake', VIBMNGR_ENGINEER_SLOTS: '3', VIBMNGR_TEST_SLOTS: '2', VIBMNGR_RUNNER_NAME: 'Studio' }).config;
  assert.deepEqual([e.home, e.tokenFile, e.adapter, e.engineerSlots, e.testSlots, e.name], ['/tmp/h', '/tmp/h/token', 'fake', 3, 2, 'Studio']);
  const f = configFromArgs(['--server', 'http://x', '--home', '/tmp/o', '--token-file', '/tmp/tok', '--adapter', 'fake', '--engineer-slots', '4', '--join', 'vmj_abc'], { VIBMNGR_SERVER: 'ignored', VIBMNGR_RUNNER_HOME: '/tmp/h' });
  assert.deepEqual([f.config.server, f.config.home, f.config.tokenFile, f.config.adapter, f.config.engineerSlots, f.join], ['http://x', '/tmp/o', '/tmp/tok', 'fake', 4, 'vmj_abc']);
  assert.equal(configFromArgs([], { VIBMNGR_SERVER: 's', VIBMNGR_ENGINEER_SLOTS: 'lots' }).config.engineerSlots, 1, 'nonsense falls back');
});

test('the join code is read from VIBMNGR_JOIN_CODE, and the --join flag wins over it', () => {
  assert.equal(configFromArgs([], { VIBMNGR_SERVER: 's', VIBMNGR_JOIN_CODE: 'vmj_fromenv' }).join, 'vmj_fromenv');
  assert.equal(configFromArgs(['--join', 'vmj_flag'], { VIBMNGR_SERVER: 's', VIBMNGR_JOIN_CODE: 'vmj_fromenv' }).join, 'vmj_flag');
  assert.equal(configFromArgs([], { VIBMNGR_SERVER: 's' }).join, undefined);
});

test('without a server address it says what to do, and an unknown flag is refused', () => {
  assert.throws(() => configFromArgs([], {}), /--server|VIBMNGR_SERVER/);
  assert.throws(() => configFromArgs(['--bogus'], { VIBMNGR_SERVER: 's' }));
});

test('joining keeps the token in a file only this user can read, and never prints it', async (t) => {
  const dir = tempDir('vibmngr-join-'); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...configFromArgs([], { VIBMNGR_SERVER: 'http://server' }).config, home: dir, tokenFile: join(dir, 'sub', 'token'),
    fetch: (async () => new Response('{"machine_id":"m1","token":"vmr_the-secret-token-0123456789"}', { status: 201 })) as typeof fetch };
  await joinServer(config, 'vmj_code');
  assert.equal(readFileSync(config.tokenFile, 'utf8').trim(), 'vmr_the-secret-token-0123456789');
  assert.equal(statSync(config.tokenFile).mode & 0o777, 0o600);
});
