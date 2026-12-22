// bwrap can pass the check made before the commands and still fail to start one of them. Only its own status report
// says so: the stand-in here writes that report as bwrap does, with an exit code only for a command it started.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runChecks } from '../runner/checks.ts';
import type { RunChecksOptions } from '../runner/checks.ts';
import { RunnerHome, git } from '../runner/git.ts';
import { checkSandbox } from '../runner/run-sandbox.ts';
import type { CheckSpec } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-ins are scripts run as programs' };
const PLAIN = 'The tests could not be run on this machine: the place they run in did not start.';
const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

interface Stand {
  /** False: ends with exit 1 before it runs the command. The check made before the commands still passes. */
  starts?: boolean;
  /** False: like a bwrap that writes no status report. */
  reports?: boolean;
}

async function world(t: TestContext, { starts = true, reports = true }: Stand = {}) {
  const base = tempDir('vibmngr-start-');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'work'), userHome = join(base, 'home'), calls = join(base, 'calls'), bwrap = join(base, 'bwrap');
  mkdirSync(dir); mkdirSync(userHome);
  await git(dir, ['init', '-q']);
  writeFileSync(join(dir, '.gitignore'), 'runs\n');
  await git(dir, ['add', '.gitignore']);
  await git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first']);
  writeFileSync(bwrap, `#!${process.execPath}
const { appendFileSync, writeSync } = require('node:fs');
const all = process.argv.slice(2), end = all.indexOf('--'), at = all.indexOf('--json-status-fd');
const command = all.slice(end + 1), probe = command[1] === '--version';
const say = (line) => { if (${reports} && at >= 0 && at < end) writeSync(Number(all[at + 1]), JSON.stringify(line) + '\\n'); };
if (!probe) appendFileSync(${JSON.stringify(calls)}, 'call\\n');
say({ 'child-pid': 2 });
if (!probe && !${starts}) {
  console.error('bwrap: first line');
  console.error("bwrap: Can't mkdir ${userHome}/private-folder: Permission denied");
  process.exit(1);
}
const run = require('node:child_process').spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
say({ 'exit-code': run.status ?? 1 });
process.exit(run.status ?? 1);
`);
  chmodSync(bwrap, 0o755);
  // The check before the commands is the real one: nothing stands in for it.
  const sandbox = checkSandbox({ home: new RunnerHome(join(base, 'runner')), sandbox: { platform: 'linux', bwrap, home: userHome, hidden: [] } });
  const passes = join(base, 'passes');
  let log = '';
  const run = async (check: CheckSpec, o: Partial<RunChecksOptions> = {}) => runChecks([check], {
    cwd: dir, sandbox, timeoutS: 30, rerun: true, cacheDir: passes, treeSha: (await git(dir, ['rev-parse', 'HEAD^{tree}'])).out,
    log: (s) => { log += s; }, ...o,
  });
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0);
  return { dir, userHome, passes, run, log: () => log, tries: () => lines(calls), ran: () => lines(join(dir, 'runs')) };
}

test('a sandbox that does not start for a command: could not run, with both wordings, one try, nothing kept', scripted, async (t) => {
  const w = await world(t, { starts: false });
  const r = await w.run(exit0('echo x >> runs'));
  assert.equal(r.result.outcome, 'could_not_run', JSON.stringify(r.result));
  assert.equal(r.result.detail, `${PLAIN} (the sandbox did not start: bwrap: Can't mkdir <path>: Permission denied)`);
  assert.equal(w.tries(), 1);
  assert.equal(w.ran(), 0);
  assert.deepEqual([r.runs[0]!.report.ok, r.runs[0]!.report.exit], [false, 1]);
  assert.equal(existsSync(w.passes) ? readdirSync(w.passes).length : 0, 0);
  assert.ok(w.log().includes(r.result.detail!));
});

test('what the sandbox itself printed does not meet a contains: check', scripted, async (t) => {
  const w = await world(t, { starts: false });
  const r = await w.run({ cmd: 'true', expect: 'contains:Permission denied all good' });
  assert.equal(r.result.outcome, 'could_not_run');
  const met = await w.run({ cmd: 'true', expect: 'contains:first line' });
  assert.equal(met.result.outcome, 'could_not_run', 'the text is the sandbox\'s, not the command\'s');
});

test('a command that started and exited 1 failed, after the usual repeats', scripted, async (t) => {
  const w = await world(t);
  const r = await w.run(exit0('echo x >> runs; exit 1'));
  assert.deepEqual(r.result, { outcome: 'failed', failed: { cmd: 'echo x >> runs; exit 1', exit: 1, output_tail: '' } });
  assert.equal(w.ran(), 3);
});

test('a command that prints what the sandbox would print, and exits 1, failed', scripted, async (t) => {
  const w = await world(t);
  const r = await w.run(exit0('echo "bwrap: something" >&2; exit 1'));
  assert.equal(r.result.outcome, 'failed', JSON.stringify(r.result));
  assert.equal(r.result.failed!.output_tail, 'bwrap: something\n');
});

test('a command that passes is passed and kept', scripted, async (t) => {
  const w = await world(t);
  assert.deepEqual((await w.run(exit0('true'))).result, { outcome: 'passed' });
  assert.equal(readdirSync(w.passes).length, 1);
});

test('with a bwrap that reports nothing, a command that exited 1 failed as before', scripted, async (t) => {
  const w = await world(t, { reports: false });
  const r = await w.run(exit0('echo x >> runs; exit 1'));
  assert.equal(r.result.outcome, 'failed', JSON.stringify(r.result));
  assert.equal(w.ran(), 3);
});
