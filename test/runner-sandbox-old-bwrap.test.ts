// A bwrap too old to know --json-status-fd can still make a sandbox. The check made first tries once more without the
// option, or every machine with such a bwrap would refuse all builds. The stand-in here rejects the option as one does.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { createSandboxSpawner, sandboxStartFailure, sandboxStatus } from '../runner/sandbox.ts';
import { tempDir } from './helpers/git.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };
const UNKNOWN = 'bwrap: Unknown option --json-status-fd';
const DENIED = 'bwrap: No permissions to create new namespace';

/** A stand-in for an old bwrap that writes down the arguments of each call. `refuses`: it cannot make a sandbox either. */
function world(t: TestContext, { refuses = false } = {}) {
  const base = tempDir('vibmngr-old-bwrap-');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home'), record = join(base, 'calls'), bwrap = join(base, 'bwrap');
  mkdirSync(home);
  writeFileSync(bwrap, `#!${process.execPath}
const all = process.argv.slice(2), end = all.indexOf('--'), at = all.indexOf('--json-status-fd');
require('node:fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify(all) + '\\n');
if (at >= 0 && at < end) {
  console.error(${JSON.stringify(UNKNOWN)});
  process.exit(1);
}
if (${refuses}) {
  console.error(${JSON.stringify(DENIED)});
  process.exit(1);
}
const run = require('node:child_process').spawnSync(all[end + 1], all.slice(end + 2), { stdio: 'inherit' });
process.exit(run.status ?? 1);
`);
  chmodSync(bwrap, 0o755);
  const calls = (): string[][] => (existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { base, home, bwrap, calls };
}

test('a bwrap that rejects the status option still makes a working sandbox, on the second try', scripted, (t) => {
  const w = world(t);
  const status = sandboxStatus({ platform: 'linux', bwrap: w.bwrap });
  assert.deepEqual([status.code, status.sandboxed], ['sandbox_on', true], status.tech);
  const [first, second, ...more] = w.calls();
  assert.equal(more.length, 0);
  const at = first!.indexOf('--json-status-fd');
  assert.ok(at >= 0 && at < first!.indexOf('--'), first!.join(' '));
  assert.ok(!second!.includes('--json-status-fd'));
  assert.deepEqual(second, first!.toSpliced(at, 2));
});

for (const exit of [0, 1]) {
  test(`with such a bwrap a command that asks for a start report runs without the option and ends with exit ${exit}`, scripted, async (t) => {
    const w = world(t);
    const spawn = createSandboxSpawner({ mode: 'read', writable: [], tools: [], network: false }, { platform: 'linux', bwrap: w.bwrap, home: w.home, hidden: [] });
    const child = spawn(process.execPath, ['-e', `process.stdout.write('ran'); process.exit(${exit})`], { cwd: w.base, stdio: ['ignore', 'pipe', 'pipe'], reportStart: true } as Parameters<typeof spawn>[2]);
    let out = '', err = '';
    child.stdout!.on('data', (piece) => { out += piece; });
    child.stderr!.on('data', (piece) => { err += piece; });
    const code = await new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    assert.deepEqual([out, code], ['ran', exit], err);
    assert.equal(sandboxStartFailure(child, code, err), null);
    const calls = w.calls();
    assert.equal(calls.length, 3, 'two for the check, one for the command');
    assert.ok(!calls[2]!.includes('--json-status-fd'), calls[2]!.join(' '));
  });
}

test('when the second try is refused too, there is no sandbox and the reason is that of the second try', scripted, (t) => {
  const w = world(t, { refuses: true });
  const status = sandboxStatus({ platform: 'linux', bwrap: w.bwrap });
  assert.deepEqual([status.code, status.sandboxed], ['sandbox_off', false]);
  assert.ok(status.tech.includes(DENIED), status.tech);
  assert.ok(!status.tech.includes('Unknown option'), status.tech);
  assert.equal(w.calls().length, 2);
});

test('a bwrap that is not there is started once only', scripted, (t) => {
  const w = world(t);
  const missing = join(w.base, 'no-bwrap');
  // Nothing runs that could write a call down, so the starts are counted where they are made.
  const starts = t.mock.method(childProcess, 'spawnSync');
  syncBuiltinESMExports();
  t.after(() => { starts.mock.restore(); syncBuiltinESMExports(); });
  const status = sandboxStatus({ platform: 'linux', bwrap: missing });
  assert.deepEqual([status.code, status.sandboxed], ['sandbox_off', false]);
  assert.equal(starts.mock.calls.filter((call) => call.arguments[0] === missing).length, 1);
});
