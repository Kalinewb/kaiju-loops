import test from 'node:test';
import assert from 'node:assert/strict';
import type { Access } from '../runner/adapters/types.ts';
import { SandboxError, createSandboxSpawner, passThroughSpawner, sandboxStatus } from '../runner/sandbox.ts';

const MISSING = { platform: 'linux', available: () => false } as const;
const access = (over: Partial<Access> = {}): Access => ({ mode: 'write', writable: ['/srv/work/a'], tools: ['edit', 'shell'], network: false, ...over });

test('on Linux without a sandbox the status says what is refused, in both wordings', () => {
  const status = sandboxStatus(MISSING);
  assert.equal(status.code, 'sandbox_off');
  assert.equal(status.sandboxed, false);
  assert.match(status.tech, /^no sandbox \(.+\): builds, checks and reading runs that start a process are refused; a provider that starts no process still works$/);
  assert.equal(
    status.plain,
    'This machine cannot keep the AI inside the project folder, so nothing is built or tested here, and a review that needs the internet is refused. Ask whoever looks after the machine to set that up.',
  );
  assert.doesNotMatch(status.plain, /\/|bwrap|bubblewrap|sandbox|only its own permissions/i);
});

test('the technical wording still carries the reason', () => {
  const status = sandboxStatus({ platform: 'linux', bwrap: '/no/such/bwrap' });
  assert.match(status.tech, /ENOENT/);
  assert.match(status.tech, /^no sandbox \(.*ENOENT.*\): builds/);
});

test('on another system both wordings stay as they were', () => {
  for (const platform of ['darwin', 'win32'] as const) {
    const status = sandboxStatus({ platform });
    assert.equal(status.code, 'sandbox_off');
    assert.match(status.tech, new RegExp(`^no sandbox \\(.*${platform}.*\\): processes start directly$`));
    assert.equal(status.plain, 'On this machine nothing keeps the AI inside the project folder, so only its own permissions limit it.');
  }
});

test('the Linux wording agrees with the spawner: builds refused, reading runs with network cannot start a process', () => {
  assert.throws(() => createSandboxSpawner(access(), MISSING), (e: unknown) => e instanceof SandboxError && e.code === 'sandbox_missing');
  const reading = createSandboxSpawner(access({ mode: 'read', network: true }), MISSING);
  assert.notEqual(reading, passThroughSpawner);
  assert.throws(() => reading(process.execPath, ['-e', '0'], { stdio: 'pipe' }), (e: unknown) => e instanceof SandboxError && e.code === 'sandbox_missing');
  // A reading run with no network starts directly, so the plain wording does not refuse it: building the spawner does not throw.
  assert.doesNotThrow(() => createSandboxSpawner(access({ mode: 'read', network: false }), MISSING));
  // One with network is built, and throws only when asked to start something.
  assert.doesNotThrow(() => createSandboxSpawner(access({ mode: 'read', network: true }), MISSING));
});
