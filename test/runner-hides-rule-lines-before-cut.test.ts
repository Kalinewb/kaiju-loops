// The lines quoted from a broken rule, and why a check or an install failed, are cut. A cut through a key leaves a part
// of it that is no longer recognised, so keys are hidden before each of these cuts. Boundary value testing: the key
// stands at every place across each edge. Every key here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { runChecks } from '../runner/checks.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { installPackages } from '../runner/install.ts';
import type { InstallEnv } from '../runner/install.ts';
import { runChecksJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { redact } from '../runner/process.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { checkGuard } from '../shared/guard.ts';
import type { GuardInput } from '../shared/guard.ts';
import { unsandboxed } from './helpers/checks.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const scripted = { skip: process.platform === 'win32' && 'the commands are shell commands' };

/** Its first character stands nowhere else in the texts built here, so even a piece of one character is found. */
const KEY = 'Q7Z9-made-up-X3W5V1J8';
/** How many characters of the key are before the edge: 0 puts it all after the cut, its length all before. */
const offsets = Array.from({ length: KEY.length + 1 }, (_, k) => k);
const hide = (text: string) => redact(text, [KEY]);

/** A line whose key starts `k` characters before its 200th character. `start` and `end` are what stands around it. */
const across200 = (start: string, k: number, end: string) => `${start}${'.'.repeat(200 - start.length - k)}${KEY}${end}`;
const lostLine = (k: number) => across200('// ', k, ' end');
const skipLine = (k: number) => across200("test.skip('", k, "', () => {});");
/** A message that starts with `lead` and whose key starts `k` characters before the `n`th character of both together. */
const acrossCut = (lead: string, n: number, k: number) => `${'-'.repeat(n - lead.length - k)}${KEY} end`;

/** A project on a remote whose main line holds `files`, and one worktree of it. */
async function project(t: TestContext, files: Record<string, string>) {
  const base = tempDir('vibmngr-rule-lines-');
  const remote = makeRemote();
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const main = pushCommit(remote.remote, files, 'A project');
  const home = new RunnerHome(join(base, 'runner'));
  const ref = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const worktree = await createWorktree(home, ref, 'N-1', 1);
  return { base, home, ref, main, dir: worktree.dir };
}

/** A tests job on a change that takes the lines of `lostLine` out of test files and puts those of `skipLine` in. */
async function refusedJob(t: TestContext, hidden: readonly string[] | undefined) {
  // Eight lines to a file: a reason quotes no more than that.
  const files = Array.from({ length: Math.ceil(offsets.length / 8) }, (_, i) => ({ path: `test/f${i}.test.ts`, at: offsets.slice(i * 8, i * 8 + 8) }));
  const text = (at: number[], line: (k: number) => string) => `${at.map(line).join('\n')}\n`;
  const p = await project(t, Object.fromEntries(files.map((f) => [f.path, text(f.at, lostLine)])));
  for (const f of files) writeFileSync(join(p.dir, f.path), text(f.at, skipLine));
  sh(p.dir, 'commit', '-q', '-a', '-m', 'The attempt');
  let log = '';
  const env: JobEnv = {
    home: p.home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { log += s; },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, hide: hidden,
  };
  const result = await runChecksJob(env, {
    kind: 'checks', project: p.ref, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' },
    task: { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [{ cmd: 'true', expect: 'exit0' }], files: [], allow_test_edits: false },
    base_sha: p.main, head_sha: sh(p.dir, 'rev-parse', 'HEAD'), timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  assert.equal(result.outcome, 'blocked');
  /** What the reasons should be when each line is shown by `show` and then cut. */
  const expected = (show: (line: string) => string) => files.flatMap((f) => [
    `existing test lost ${f.at.length} line(s): ${f.path}${f.at.map((k) => `\n  lost: ${show(lostLine(k)).slice(0, 200)}`).join('')}`,
    `existing test file switches tests off: ${f.path}${f.at.map((k) => `\n  added: ${show(skipLine(k)).slice(0, 200)}`).join('')}`,
  ]);
  return { techs: result.blocks!.map((b) => b.tech), log, expected };
}

test('a key anywhere across the 200th character of a removed or an added line leaves no piece in the reasons', scripted, async (t) => {
  const { techs, log, expected } = await refusedJob(t, [KEY]);
  assert.deepEqual(techs, expected(hide));
  assert.ok(!`${techs.join()}${log}`.includes('Q'), 'a piece of the key is left');
});

test('without keys to hide, the reasons quote the lines as they are', scripted, async (t) => {
  const { techs, log, expected } = await refusedJob(t, undefined);
  assert.deepEqual(techs, expected((line) => line));
  for (const tech of techs) assert.ok(log.includes(tech));
});

test('the same rules are reported however the quoted lines are shown, also when the line at fault holds the key', () => {
  const input: GuardInput = {
    changes: [
      { status: 'M', path: 'test/a.test.ts', removedLines: [`assert.ok('${KEY}');`], addedLines: [`test.skip('${KEY}', () => {});`] },
      { status: 'M', path: 'test/run.sh', removedLines: [`check ${KEY}`], addedLines: [`exit 0 # ${KEY}`] },
    ],
    uncommitted: false, task: {},
    config: { protectedGlobs: [], ownerOnlyGlobs: [], testGlobs: ['test/*.test.ts'], appendOnlyGlobs: ['test/run.sh'] },
  };
  const rules = (blocks: ReturnType<typeof checkGuard>) => blocks.map((b) => [b.rule, b.path]);
  const plain = checkGuard(input);
  assert.deepEqual(rules(plain), [
    ['test_lines_removed', 'test/a.test.ts'], ['test_switched_off', 'test/a.test.ts'],
    ['append_only_lost', 'test/run.sh'], ['append_only_exit', 'test/run.sh'],
  ]);
  // A function that leaves nothing of a line would hide every broken rule, if the rules judged what it gives back.
  for (const show of [hide, () => '']) assert.deepEqual(rules(checkGuard(input, show)), rules(plain));
  assert.ok(checkGuard(input, hide).every((b) => !b.tech.includes(KEY)));
  assert.ok(plain[1]!.tech.endsWith(`\n  added: test.skip('${KEY}', () => {});`));
});

test('a sandbox that refuses a check leaves no piece of a key across the 4,000th character of its reason', async (t) => {
  const cwd = tempDir('vibmngr-rule-lines-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const k of offsets) {
    const message = acrossCut('', 4000, k);
    for (const keys of [[KEY], undefined]) {
      let log = '';
      const r = await runChecks([{ cmd: 'true', expect: 'exit0' }], { cwd, sandbox: async () => { throw new Error(message); }, timeoutS: 30, hide: keys, log: (s) => { log += s; } });
      const detail = (keys ? hide(message) : message).slice(0, 4000);
      assert.deepEqual([r.result, log], [{ outcome: 'could_not_run', detail }, `${detail}\n`], `${k} characters before the edge`);
      if (keys) assert.ok(!detail.includes('Q'), `${k} characters before the edge`);
    }
  }
});

const COULD_NOT = "The project's packages could not be installed: ";

test('an install that breaks leaves no piece of a key across the 4,000th character of why', scripted, async (t) => {
  const { home, dir } = await project(t, { 'package.json': '{}\n' });
  for (const k of offsets) {
    const message = acrossCut(COULD_NOT, 4000, k);
    for (const keys of [[KEY], undefined]) {
      let log = '', broke = false;
      // The first line of the job log fails, which stands for any error on the way.
      const env: InstallEnv = { home, hide: keys, sandbox: { platform: 'darwin' }, log: (s) => { if (!broke) { broke = true; throw new Error(message); } log += s; } };
      const why = await installPackages(env, dir, 'main', { cmd: 'true', timeout_s: 30 });
      const expected = (keys ? hide(`${COULD_NOT}${message}`) : `${COULD_NOT}${message}`).slice(0, 4000);
      assert.deepEqual([why, log], [expected, `${expected}\n`], `${k} characters before the edge`);
      if (keys) assert.ok(!expected.includes('Q'), `${k} characters before the edge`);
    }
  }
});

test('a failed install leaves no piece of a key across the 600th character of its reason', scripted, async (t) => {
  const { home, dir } = await project(t, { 'package.json': '{}\n' });
  for (const k of offsets) {
    // The reason names the command, in quotes.
    const cmd = `exit 1 # ${acrossCut('"exit 1 # ', 600, k)}`;
    for (const keys of [[KEY], undefined]) {
      const why = await installPackages({ home, hide: keys, sandbox: { platform: 'darwin' }, log: () => {} }, dir, 'main', { cmd, timeout_s: 30 });
      const reason = `"${cmd}" ended with exit 1`;
      assert.equal(why, `${COULD_NOT}${(keys ? hide(reason) : reason).slice(0, 600)}.`, `${k} characters before the edge`);
      if (keys) assert.ok(!why!.includes('Q'), `${k} characters before the edge`);
    }
  }
});

test('the files an install left leave no piece of a key across the 3,000th character of their names', scripted, async (t) => {
  const { base, home, dir } = await project(t, { 'package.json': '{}\n' });
  const list = join(base, 'names');
  // Fourteen names of 200 characters, each with ', ' after it, put the fifteenth at character 2,828.
  const first = Array.from({ length: 14 }, (_, i) => `f${String(i).padStart(2, '0')}${'.'.repeat(197)}`);
  for (const k of offsets) {
    const names = [...first, `f14${'.'.repeat(3000 - 14 * 202 - 3 - k)}${KEY}`];
    writeFileSync(list, `${names.join('\n')}\n`);
    for (const keys of [[KEY], undefined]) {
      const env: InstallEnv = { home, hide: keys, sandbox: { platform: 'darwin' }, log: () => {} };
      const why = await installPackages(env, dir, 'main', { cmd: `xargs touch < "${list}"`, timeout_s: 30 });
      const joined = names.join(', ');
      assert.equal(why, `Installing the packages left files that git would commit: ${(keys ? hide(joined) : joined).slice(0, 3000)}. Add them to .gitignore, or use an install command that does not write them.`, `${k} characters before the edge`);
      if (keys) assert.ok(!why!.includes('Q'), `${k} characters before the edge`);
    }
  }
});
