// The tests judge only what was committed: a file the engineer wrote and never committed is removed before the first
// command, because the merge would go on without it. A file that .gitignore names stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree, openFolders } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { ChecksPayload, ChecksResult, RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

const LINE = /without committing/;
const noWindows = { skip: process.platform === 'win32' && 'the test makes links and scripts, which Windows does not allow every user' };

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
}

/** A project without an install command, and one attempt that committed `committed`. */
async function attempt(t: { after(fn: () => void): void }, committed: Record<string, string> = {}) {
  const remote = makeRemote(); const root = tempDir('vibmngr-committed-home-'); const outside = tempDir('vibmngr-committed-out-');
  // Opened first: a test that fails can leave a read-only folder behind.
  t.after(() => { remote.close(); openFolders(root); rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  write(wt.dir, committed);
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '--allow-empty', '-m', 'The attempt');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const events: RunnerEvent[] = []; const log: string[] = [];
  const job = (...cmds: string[]) => runChecksJob({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: (e) => events.push(e), log: (s) => log.push(s), signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  }, {
    kind: 'checks', project, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' }, base_sha: remote.seed, head_sha: head, timeout_s: 20,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: cmds.map((cmd) => ({ cmd, expect: 'exit0' })), files: [], allow_test_edits: false },
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  } satisfies ChecksPayload);
  /** The lines of the job log about files nobody committed. */
  const said = () => log.join('').split('\n').filter((line) => LINE.test(line));
  return { wt, job, events, log, said, outside };
}

/** The last line of a failed result's output. */
const lastLine = (r: ChecksResult) => r.failed!.output_tail.trimEnd().split('\n').at(-1)!;

test('a command that needs a file which was not committed fails, and the output and the log name it', async (t) => {
  const a = await attempt(t);
  write(a.wt.dir, { 'helper.txt': 'x\n' });
  const r = await a.job('cat helper.txt');
  assert.equal(r.outcome, 'failed');
  const line = 'The engineer left 1 file without committing it, so the tests do not see it: helper.txt';
  assert.ok(r.failed!.output_tail.endsWith(`\n${line}`), r.failed!.output_tail);
  assert.deepEqual(a.said(), [line]);
});

test('the same file committed passes, and neither the log nor the result speaks of it', async (t) => {
  const a = await attempt(t, { 'helper.txt': 'x\n' });
  assert.deepEqual(await a.job('cat helper.txt'), { outcome: 'passed' });
  assert.deepEqual(a.said(), []);
});

for (const [name, path, ownRepository] of [['a new folder', 'src/new/helper.txt', false], ['a new folder that is a git repository', 'lib/helper.txt', true]] as const) {
  test(`a file inside ${name} is removed too`, async (t) => {
    const a = await attempt(t);
    write(a.wt.dir, { [path]: 'x\n' });
    if (ownRepository) { const lib = join(a.wt.dir, 'lib'); sh(lib, 'init', '-q'); sh(lib, 'add', '-A'); sh(lib, 'commit', '-q', '-m', 'own'); }
    const r = await a.job(`cat ${path}`);
    assert.equal(r.outcome, 'failed');
    assert.match(lastLine(r), LINE);
    assert.ok(lastLine(r).includes(ownRepository ? 'lib/' : path), lastLine(r));
    assert.equal(a.said().length, 1);
  });
}

test('an empty folder, which no commit can hold, is removed without a line about files', async (t) => {
  const a = await attempt(t);
  mkdirSync(join(a.wt.dir, 'empty'));
  assert.deepEqual(await a.job('test ! -e empty'), { outcome: 'passed' });
  assert.deepEqual(a.said(), []);
});

test('a file that a committed .gitignore names is still there for the command', async (t) => {
  const a = await attempt(t, { '.gitignore': 'local.env\n' });
  write(a.wt.dir, { 'local.env': 'x\n' });
  assert.deepEqual(await a.job('cat local.env'), { outcome: 'passed' });
  assert.deepEqual(a.said(), []);
});

test('a file that only a .gitignore nobody committed names is removed', async (t) => {
  const a = await attempt(t);
  write(a.wt.dir, { 'src/.gitignore': 'helper.txt\n', 'src/helper.txt': 'x\n' });
  const r = await a.job('cat src/helper.txt');
  assert.equal(r.outcome, 'failed');
  assert.equal(lastLine(r), 'The engineer left 2 files without committing them, so the tests do not see them: src/.gitignore, src/helper.txt');
});

test('a changed tracked file is still refused, whatever untracked file is beside it, and no command runs', async (t) => {
  const a = await attempt(t, { 'app.txt': 'one\n' });
  write(a.wt.dir, { 'app.txt': 'left over\n', 'stray.txt': 'x\n' });
  assert.deepEqual(await a.job('true'), { outcome: 'blocked', blocks: [{ rule: 'uncommitted', tech: 'uncommitted changes left in the worktree' }] });
  assert.deepEqual(a.events, []);
  assert.deepEqual(a.said(), []);
});

test('after a stray file was removed, a second job on the same commit uses the kept pass and runs no command', async (t) => {
  const a = await attempt(t);
  write(a.wt.dir, { 'stray.txt': 'x\n' });
  const runs = join(a.outside, 'runs');
  const cmd = `echo x >> '${runs}'`;
  assert.equal((await a.job(cmd)).outcome, 'passed');
  assert.equal(existsSync(join(a.wt.dir, 'stray.txt')), false);
  assert.equal((await a.job(cmd)).outcome, 'passed');
  assert.equal(readFileSync(runs, 'utf8'), 'x\n');
});

test('after 10,000 characters of output the line about the file is within the last 2,000', async (t) => {
  const a = await attempt(t);
  write(a.wt.dir, { 'helper.txt': 'x\n' });
  const r = await a.job(`head -c 10000 /dev/zero | tr '\\0' y; exit 1`);
  assert.equal(r.outcome, 'failed');
  assert.match(r.failed!.output_tail.slice(-2000), /so the tests do not see it: helper\.txt$/);
});

test('at most 20 names are given, and the rest are counted', async (t) => {
  const a = await attempt(t);
  write(a.wt.dir, Object.fromEntries(Array.from({ length: 27 }, (_, i) => [`f${String(i).padStart(2, '0')}`, 'x\n'])));
  const r = await a.job('exit 1');
  const names = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, '0')}`).join(', ');
  assert.equal(lastLine(r), `The engineer left 27 files without committing them, so the tests do not see them: ${names} and 7 more`);
});

test('long names are cut to 500 characters in all, and a line break in a name is taken out', { skip: process.platform === 'win32' && 'Windows allows no line break in a file name' }, async (t) => {
  const a = await attempt(t);
  write(a.wt.dir, { 'a\nb': 'x\n', ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`long${i}${'n'.repeat(200)}`, 'x\n'])) });
  const r = await a.job('exit 1');
  const [said, names] = lastLine(r).split('see them: ');
  assert.match(said, /left 6 files/);
  assert.equal(names, `ab, long0${'n'.repeat(200)}, long1${'n'.repeat(200)} and 3 more`);
  assert.ok(names.replace(/ and 3 more$/, '').length <= 500);
  assert.deepEqual(a.said(), [lastLine(r)]);
});

const asRoot = process.platform === 'win32' ? 'Windows has no read-only folders of this kind'
  : process.getuid?.() === 0 && 'root can remove files from a read-only folder, so nothing would be proved';

test('a read-only folder that the engineer left uncommitted, with a file in it, is gone after the tests job', { skip: asRoot }, async (t) => {
  const a = await attempt(t);
  write(a.wt.dir, { 'locked/deeper/inside.txt': 'x\n' });
  chmodSync(join(a.wt.dir, 'locked/deeper'), 0o555);
  chmodSync(join(a.wt.dir, 'locked'), 0o555);
  assert.deepEqual(await a.job('test ! -e locked'), { outcome: 'passed' });
  assert.equal(existsSync(join(a.wt.dir, 'locked')), false);
  assert.equal(a.said().length, 1);
});

test('an untracked link to a folder outside is removed, and that folder keeps its files', noWindows, async (t) => {
  const a = await attempt(t);
  write(a.outside, { 'keep.txt': 'x\n' });
  symlinkSync(a.outside, join(a.wt.dir, 'link'));
  assert.deepEqual(await a.job('test ! -e link'), { outcome: 'passed' });
  assert.equal(readFileSync(join(a.outside, 'keep.txt'), 'utf8'), 'x\n');
});

for (const [verb, what] of [['ls-files', 'listed'], ['clean', 'removed']] as const) {
  test(`when the files cannot be ${what}, the tests are not run and git's reason is given`, noWindows, async (t) => {
    const a = await attempt(t);
    write(a.wt.dir, { 'stray.txt': 'x\n' });
    // A stand-in for git that refuses this one command and passes every other one on.
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    write(a.outside, { git: `#!/bin/sh\nif [ "$1" = ${verb} ]; then echo 'Permission denied by the test' >&2; exit 1; fi\nexec '${real}' "$@"\n` });
    chmodSync(join(a.outside, 'git'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${a.outside}${delimiter}${path}`;
    let r: ChecksResult;
    try { r = await a.job('true'); } finally { process.env.PATH = path; }
    assert.equal(r.outcome, 'could_not_run');
    assert.match(r.detail!, new RegExp(`tests were not run: git ${verb} failed: Permission denied by the test`));
    assert.deepEqual(a.events, []);
    assert.equal(existsSync(a.wt.dir), true, 'the worktree stays, as after the other reasons the tests could not run, for them to run again');
  });
}
