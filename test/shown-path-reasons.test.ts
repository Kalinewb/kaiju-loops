// An agent chooses the file names. One with a line break or a direction mark must not add a line to the reason of a refused
// change or of a wait, while the rules and a result keep the exact name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { claimWork } from '../server/engine/claim.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { next } from '../shared/flow.ts';
import { checkGuard } from '../shared/guard.ts';
import type { GuardInput, GuardRule } from '../shared/guard.ts';
import { words } from '../shared/words.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

/** A line break of any kind, or a character that turns the direction of a text. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** Every way a reason could be split into lines. */
const lines = (text: string) => text.split(/[\n\r\u2028\u2029]/);
/** A line feed, the line separator and the mark that turns the direction. */
const MARKS = [['a line feed', '\n', '\\n'], ['U+2028', '\u2028', '\\u2028'], ['U+202E', '\u202e', '\\u202e']] as const;

interface Case {
  rule: GuardRule;
  /** The name of the file, holding `x` where a mark may stand. */
  path: (x: string) => string;
  change: { status: 'A' | 'M' | 'D'; removedLines?: string[]; addedLines?: string[] };
  /** The reason, around the name as it is written. */
  tech: (name: string) => string;
}

const CASES: Case[] = [
  { rule: 'owner_only_path', path: (x) => `owner/a${x}b`, change: { status: 'M' }, tech: (n) => `owner-only path changed (M): ${n}` },
  { rule: 'protected_path', path: (x) => `locked/a${x}b`, change: { status: 'M' }, tech: (n) => `protected path changed (M): ${n}` },
  { rule: 'append_only_lost', path: (x) => `runs/a${x}b`, change: { status: 'M', removedLines: ['case'] }, tech: (n) => `append-only runner lost 1 line(s): ${n}\n  lost: case` },
  { rule: 'append_only_lost', path: (x) => `runs/a${x}b`, change: { status: 'D' }, tech: (n) => `append-only file deleted, all its lines lost: ${n}` },
  { rule: 'append_only_exit', path: (x) => `runs/a${x}b`, change: { status: 'M', addedLines: ['exit 0'] }, tech: (n) => `append-only runner gained a top-level exit/return: ${n}` },
  { rule: 'test_deleted', path: (x) => `test/a${x}b.test.ts`, change: { status: 'D' }, tech: (n) => `existing test deleted: ${n}` },
  { rule: 'test_lines_removed', path: (x) => `test/a${x}b.test.ts`, change: { status: 'M', removedLines: ['old'] }, tech: (n) => `existing test lost 1 line(s): ${n}\n  lost: old` },
  { rule: 'test_switched_off', path: (x) => `test/a${x}b.test.ts`, change: { status: 'M', addedLines: ["test.skip('a');"] }, tech: (n) => `existing test file switches tests off: ${n}\n  added: test.skip('a');` },
  { rule: 'test_switched_off', path: (x) => `test/a${x}b.test.ts`, change: { status: 'A', addedLines: ["test.only('a');"] }, tech: (n) => `new test file runs only some tests: ${n}\n  added: test.only('a');` },
  { rule: 'dotfile_committed', path: (x) => `.claude/a${x}b`, change: { status: 'A' }, tech: (n) => `home dotfile committed: ${n}` },
  { rule: 'version_changed', path: (x) => `a${x}b/manifest.json`, change: { status: 'M' }, tech: (n) => `version changed in ${n}: 1 -> 2` },
];

const config = { protectedGlobs: ['locked/*'], ownerOnlyGlobs: ['owner/*'], testGlobs: ['test/*'], appendOnlyGlobs: ['runs/*'] };
const refuse = (c: Case, path: string) => checkGuard({
  changes: [{ ...c.change, path }], versions: [{ path, before: '1', after: '2' }], uncommitted: false, task: {}, config,
} satisfies GuardInput);

/** The technical reason recorded for an attempt whose change these rules refused. */
function recorded(blocks: ReturnType<typeof checkGuard>): string {
  const t = next({ id: 'N-1', stage: 'tests', attemptsCount: 0, solo: false }, { id: 'a1', n: 1 },
    { type: 'checks_done', result: { outcome: 'blocked', blocks } }, { projectStage: 'development', maxAttempts: 3 });
  const fail = t!.attemptEnd!.fail!;
  assert.equal(fail.code, 'guard_blocked');
  return words(fail.code, fail.params).tech;
}

test('a name with a line break or a direction mark is refused by the same rule and adds no line to a reason', () => {
  for (const c of CASES) {
    for (const [what, mark, escaped] of MARKS) {
      const about = `${c.rule}, ${c.change.status}, ${what}`;
      const path = c.path(mark);
      const blocks = refuse(c, path);
      const plain = refuse(c, c.path('-'));
      assert.deepEqual(blocks.map((b) => b.rule), plain.map((b) => b.rule), about);
      const block = blocks.find((b) => b.rule === c.rule)!;
      assert.equal(block.path, path, about);
      const name = `"${c.path(escaped)}"`;
      assert.equal(block.tech, c.tech(name), about);
      assert.equal(lines(block.tech).length, lines(c.tech('a')).length, about);

      const tech = recorded([block]);
      assert.equal(lines(tech).length, 1, tech);
      assert.doesNotMatch(tech, UNSAFE, about);
      assert.ok(tech.endsWith(`${c.rule} (${name})`), tech);
    }
  }
});

test('with ordinary names the reasons read as before', () => {
  for (const c of CASES) {
    for (const x of [' ', 'ö', '日']) {
      const path = c.path(x);
      const block = refuse(c, path).find((b) => b.rule === c.rule)!;
      assert.equal(block.tech, c.tech(path));
      assert.equal(recorded([block]), `Attempt 1 refused by the change rules: ${c.rule} (${path})`);
    }
  }
});

test('the two rules without a chosen name keep their reasons', () => {
  const ledger = checkGuard({ changes: [{ status: 'D', path: 'UPSTREAM-LEDGER.md' }], uncommitted: true, task: {}, config });
  assert.deepEqual(ledger.map((b) => [b.rule, b.path, b.tech]), [
    ['ledger_removed', 'UPSTREAM-LEDGER.md', 'UPSTREAM-LEDGER.md is append-only and was deleted'],
    ['uncommitted', undefined, 'uncommitted changes left in the worktree'],
  ]);
  assert.equal(recorded([ledger[1]!]), 'Attempt 1 refused by the change rules: uncommitted');
});

/** The technical cause of the wait of a task on the same file as one that is being built, through the real claim. */
function overlapCause(t: test.TestContext, file: string): string {
  const s = setup(); const c = clock(); t.after(s.close);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  seedProject(s.db, m.machine_id, { engineersMax: 3, files: [file] });
  s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { files: [file] });
  c.tick(5000);
  assert.equal(claimWork(makeCtx(s.db, c), m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 }), null);
  return one<{ cause_tech: string }>(s.db, "SELECT cause_tech FROM phases WHERE task_id='N-2' AND ended_at IS NULL AND cause_code='waiting_overlap'").cause_tech;
}

test('the technical cause of an overlap wait is one line', (t) => {
  for (const [what, mark, escaped] of MARKS) {
    const tech = overlapCause(t, `src/a${mark}b.ts`);
    assert.doesNotMatch(tech, UNSAFE, what);
    assert.equal(tech, `overlaps N-1 on "src/a${escaped}b.ts"`, what);
  }
  assert.equal(overlapCause(t, 'src/my ö 日.ts'), 'overlaps N-1 on src/my ö 日.ts');
});

test('a known key inside such a name stays hidden in what the checks report', { skip: process.platform === 'win32' && 'the name cannot be a file there' }, async (t) => {
  // Made up. Its quote and backslash are written differently once the name is escaped.
  const key = 'Q7Z9-made"up\\X3W5V1J8';
  const base = tempDir('vibmngr-shown-reasons-');
  const remote = makeRemote();
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const main = pushCommit(remote.remote, { 'README.md': 'A project\n' }, 'A project');
  const home = new RunnerHome(join(base, 'runner'));
  const ref = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const { dir } = await createWorktree(home, ref, 'N-1', 1);
  const path = `locked/${key}\nmade up`;
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), 'x\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'The attempt');
  let log = '';
  const env: JobEnv = {
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { log += s; },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, hide: [key],
  };
  const result = await runChecksJob(env, {
    kind: 'checks', project: ref, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' },
    task: { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [{ cmd: 'true', expect: 'exit0' }], files: [], allow_test_edits: false },
    base_sha: main, head_sha: sh(dir, 'rev-parse', 'HEAD'), timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: ['locked/*'], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  assert.equal(result.outcome, 'blocked');
  assert.ok(!`${JSON.stringify(result)}${log}`.includes('X3W5V1J8'), `${JSON.stringify(result)}${log}`);
  assert.equal(lines(result.blocks![0]!.tech).length, 1);
});
