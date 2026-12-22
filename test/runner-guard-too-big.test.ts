// A diff too big to read (over 64 MiB) counts as a lost line, so a test that is rewritten to something huge is still
// blocked by the change rules, and no check runs. The setup is copied from runner-guard.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { ChecksPayload, ChecksResult, RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const ODD = 'tests/mit Leerzeichen/größe 日本.txt';
const SEED = {
  'src/app.ts': 'one\ntwo\n',
  'test/a.test.ts': 'first\n-- a note\n++ another\nlast\n',
  'test/open.txt': 'alpha\nomega', // no line end
  [ODD]: 'eins\nzwei\n',
  'test/data.bin': 'a\0b\n',
  'UPSTREAM-LEDGER.md': 'row\n',
  'manifest.json': '{"version":"1.0.0","name":"x"}\n',
  'docs/PLAN.md': 'plan\n',
};

/** A project with tests, and one attempt that does `edit` in its worktree and commits it. */
async function attempt(t: { after(fn: () => void): void }, edit: (dir: string) => void, over: Partial<ChecksPayload> = {}) {
  const remote = makeRemote(); const root = tempDir('vibmngr-guard-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const seed = pushCommit(remote.remote, SEED, 'Tests and a plan');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  edit(wt.dir);
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '--allow-empty', '-m', 'The attempt');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const ran = join(root, 'a-check-ran');
  const payload: ChecksPayload = {
    kind: 'checks', project, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' }, base_sha: seed, head_sha: head, timeout_s: 20,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [{ cmd: `touch '${ran}'`, expect: 'exit0' }], files: [], allow_test_edits: false },
    ownerOnlyGlobs: ['AGENTS.md', 'docs/*'], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [], ...over,
  };
  const events: RunnerEvent[] = []; const log: string[] = [];
  const run = (p: ChecksPayload = payload) => runChecksJob({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: (e) => events.push(e), log: (s) => log.push(s), signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  }, p);
  /** Runs the job and says whether a check command ran, by what it left behind and by what was reported. */
  const outcome = async (p?: ChecksPayload) => { const result = await run(p); assert.equal(events.length > 0, existsSync(ran)); return { result, checked: existsSync(ran) }; };
  return { remote, seed, wt, head, payload, outcome, log, root };
}
const write = (files: Record<string, string>) => (dir: string) => {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
};
const broke = (r: ChecksResult) => (r.blocks ?? []).map((b) => [b.rule, b.path]);

// 34,000,000 lines of "z\n" are 68,000,000 bytes: more than the 64 MiB (67,108,864) a diff may have.
const HUGE = 'z\n'.repeat(34_000_000);

test('a test rewritten to a diff too big to read is blocked as a lost line, and no check runs', async (t) => {
  const a = await attempt(t, write({ 'test/a.test.ts': HUGE }));
  const { result, checked } = await a.outcome();
  assert.equal(result.outcome, 'blocked'); assert.equal(checked, false);
  assert.deepEqual(broke(result), [['test_lines_removed', 'test/a.test.ts']]);
});

test('the same size on a path that is not a test is not blocked by a lost-line rule', async (t) => {
  const a = await attempt(t, write({ 'src/app.ts': HUGE }));
  const { result } = await a.outcome();
  assert.deepEqual((result.blocks ?? []).filter((b) => b.rule === 'test_lines_removed' || b.rule === 'append_only_lost'), []);
  assert.deepEqual(result, { outcome: 'passed' });
});

test('the block for a diff too big to read uses the guard sentence for a lost line and does not repeat the content', async (t) => {
  const a = await attempt(t, write({ 'test/a.test.ts': HUGE }));
  const { result } = await a.outcome();
  assert.equal(result.outcome, 'blocked');
  const [block] = result.blocks ?? [];
  assert.equal(block.tech, 'existing test lost 1 line(s): test/a.test.ts\n  lost: (the lines of this file cannot be shown: it is binary or too big)');
  assert.doesNotMatch(JSON.stringify(result) + a.log.join(''), /zzz/);
});
