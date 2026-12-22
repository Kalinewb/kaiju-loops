import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnerWithStatus, sandboxStatus } from '../runner/sandbox.ts';

const skip = process.platform === 'win32';

function folder(): string {
  return mkdtempSync(join(tmpdir(), 'vibmngr-reason-'));
}

test('a refusal from bwrap keeps its words and loses the folder', { skip }, () => {
  const dir = folder();
  try {
    const standIn = join(dir, 'bwrap');
    writeFileSync(standIn, `#!/bin/sh\necho "bwrap: Can't mkdir ${dir}/owner-private-folder: Permission denied" >&2\nexit 1\n`);
    chmodSync(standIn, 0o755);
    const { tech } = sandboxStatus({ platform: 'linux', bwrap: standIn });
    assert.match(tech, /Permission denied/);
    assert.match(tech, /<path>/);
    assert.ok(!tech.includes(dir), tech);
    assert.ok(!tech.includes('owner-private-folder'), tech);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing program keeps its error code and loses the folder', { skip }, () => {
  const dir = folder();
  try {
    const { tech } = sandboxStatus({ platform: 'linux', bwrap: join(dir, 'missing-bwrap') });
    assert.match(tech, /ENOENT/);
    assert.match(tech, /^no sandbox \(.*ENOENT.*\): builds/);
    assert.ok(!tech.includes(dir), tech);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the status that goes with a spawner is path-free too', { skip }, () => {
  const dir = folder();
  try {
    const { status } = spawnerWithStatus(
      { mode: 'read', writable: [], tools: [], network: false },
      { platform: 'linux', bwrap: join(dir, 'missing-bwrap'), allowUnsandboxed: true },
    );
    assert.equal(status.code, 'sandbox_off');
    assert.match(status.tech, /ENOENT/);
    assert.ok(!status.tech.includes(dir), status.tech);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
