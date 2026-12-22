import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxStatus } from '../runner/sandbox.ts';

const skip = process.platform === 'win32';

function withStandIn(message: (dir: string) => string, check: (dir: string, tech: string) => void, home?: (dir: string) => string): void {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-glued-'));
  try {
    const standIn = join(dir, 'bwrap');
    writeFileSync(standIn, `#!/bin/sh\necho "${message(dir)}" >&2\nexit 1\n`);
    chmodSync(standIn, 0o755);
    const { tech } = sandboxStatus({ platform: 'linux', bwrap: standIn, ...(home ? { home: home(dir) } : {}) });
    check(dir, tech);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a folder glued after a colon is hidden, the words stay', { skip }, () => {
  withStandIn((d) => `bwrap: open:${d}/owner-private-folder: No such file or directory (ENOENT)`, (dir, tech) => {
    assert.match(tech, /ENOENT/);
    assert.match(tech, /No such file or directory/);
    assert.match(tech, /<path>/);
    assert.ok(!tech.includes(dir), tech);
    assert.ok(!tech.includes('owner-private-folder'), tech);
  });
});

test('a folder glued after a semicolon is hidden', { skip }, () => {
  withStandIn((d) => `a;${d}/second`, (dir, tech) => {
    assert.ok(!tech.includes(dir), tech);
    assert.ok(tech.includes('a;'), tech);
  });
});

test('the home option is hidden when glued to a word', { skip }, () => {
  withStandIn((d) => `err:${d}/x`, (dir, tech) => {
    assert.ok(!tech.includes(dir), tech);
  }, (d) => d);
});

test('a missing program keeps its error code and loses the folder', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-glued-'));
  try {
    const { tech } = sandboxStatus({ platform: 'linux', bwrap: join(dir, 'missing-bwrap') });
    assert.match(tech, /^no sandbox \(.*ENOENT.*\): builds/);
    assert.ok(!tech.includes(dir), tech);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
