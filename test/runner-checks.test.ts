import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runChecks } from '../runner/checks.ts';
import { parseExpect } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';
import { unsandboxed } from './helpers/checks.ts';

const dir = tempDir('vibmngr-checks-');
test.after(() => rmSync(dir, { recursive: true, force: true }));
const run = (checks: { cmd: string; expect: string }[], timeoutS = 20) => runChecks(checks, { cwd: dir, sandbox: unsandboxed, timeoutS });

test('exit0 passes on exit 0 and fails on any other exit, with the end of the output kept', async () => {
  const pass = await run([{ cmd: 'echo fine', expect: 'exit0' }]);
  assert.deepEqual(pass.result, { outcome: 'passed' });
  assert.equal(pass.runs[0].report.ok, true); assert.equal(pass.runs[0].report.exit, 0); assert.equal(pass.runs[0].report.layer, 'own'); assert.equal(pass.runs[0].report.cached, false);
  const fail = await run([{ cmd: 'echo about to fail; exit 3', expect: 'exit0' }]);
  assert.equal(fail.result.outcome, 'failed');
  assert.deepEqual(fail.result.failed, { cmd: 'echo about to fail; exit 3', exit: 3, output_tail: 'about to fail\n' });
  assert.equal(fail.runs[0].report.ok, false);
});

test('contains: passes when the output holds the text, from standard output or errors, and fails when it does not', async () => {
  assert.equal((await run([{ cmd: 'echo all 12 tests passed', expect: 'contains:12 tests passed' }])).result.outcome, 'passed');
  assert.equal((await run([{ cmd: 'echo warning >&2', expect: 'contains:warning' }])).result.outcome, 'passed');
  const no = await run([{ cmd: 'echo 3 failed', expect: 'contains:0 failed' }]);
  assert.equal(no.result.outcome, 'failed'); assert.equal(no.result.failed?.exit, 0);
  assert.equal((await run([{ cmd: 'echo ok; exit 1', expect: 'contains:ok' }])).result.outcome, 'passed', 'contains judges the text, not the exit code');
});

test('the checks run in order, in the working folder, and stop at the first one that fails', async () => {
  writeFileSync(join(dir, 'there.txt'), 'x');
  const r = await run([{ cmd: 'test -f there.txt', expect: 'exit0' }, { cmd: 'exit 1', expect: 'exit0' }, { cmd: 'echo never', expect: 'exit0' }]);
  assert.equal(r.result.outcome, 'failed'); assert.equal(r.runs.length, 2);
  assert.deepEqual(r.runs.map((x) => x.report.ok), [true, false]);
});

test('a command that runs too long is "could not run", not "failed", and it is stopped', async () => {
  const started = Date.now();
  const r = await runChecks([{ cmd: 'sleep 30', expect: 'exit0' }], { cwd: dir, sandbox: unsandboxed, timeoutS: 0.3 });
  assert.equal(r.result.outcome, 'could_not_run'); assert.match(r.result.detail!, /longer than/);
  assert.ok(Date.now() - started < 5000, 'the process was killed, not waited for');
  assert.equal(r.result.failed, undefined);
});

test('a command that cannot start is "could not run"; a missing folder too; an expectation nobody understands too', async () => {
  const gone = await runChecks([{ cmd: 'echo x', expect: 'exit0' }], { cwd: join(dir, 'missing'), sandbox: unsandboxed, timeoutS: 5 });
  assert.equal(gone.result.outcome, 'could_not_run'); assert.match(gone.result.detail!, /could not start/);
  const odd = await run([{ cmd: 'echo x', expect: 'maybe' }]);
  assert.equal(odd.result.outcome, 'could_not_run'); assert.match(odd.result.detail!, /not understood/);
  const none = await run([]);
  assert.equal(none.result.outcome, 'could_not_run');
  assert.equal((await run([{ cmd: 'no-such-command-anywhere', expect: 'exit0' }])).result.outcome, 'failed', 'a command that is not found exits 127: that is a failure of the change');
});

test('the log gets what ran, and a fixed clock gives the duration', async () => {
  let t = 1000; const lines: string[] = [];
  const r = await runChecks([{ cmd: 'echo hi', expect: 'exit0' }], { cwd: dir, sandbox: unsandboxed, timeoutS: 5, clock: () => (t += 250), log: (s) => lines.push(s), treeSha: 'tree123', layer: 'static' });
  assert.equal(r.runs[0].report.duration_ms, 250); assert.equal(r.runs[0].report.tree_sha, 'tree123'); assert.equal(r.runs[0].report.layer, 'static');
  assert.ok(lines.join('').includes('$ echo hi') && lines.join('').includes('hi'));
});

test('what an expectation may say', () => {
  assert.deepEqual(parseExpect('exit0'), { kind: 'exit0' });
  assert.deepEqual(parseExpect('contains:ok'), { kind: 'contains', text: 'ok' });
  assert.equal(parseExpect('contains:'), null); assert.equal(parseExpect('exit1'), null); assert.equal(parseExpect(''), null);
});
