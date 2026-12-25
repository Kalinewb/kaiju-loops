// Broken change rules in order of importance: the most serious one is named, and a long list never loses it.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { claimWork } from '../server/engine/claim.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { finishWork } from '../server/engine/report.ts';
import { byImportance, type GuardRule } from '../shared/guard.ts';
import { BLOCK_LIMITS, parseResult } from '../shared/runner-api.ts';
import type { ChecksPayload, ChecksResult, ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

test('the test rules come first, equal ones keep their order, and the given list is left as it was', () => {
  const rules: GuardRule[] = ['protected_path', 'test_lines_removed', 'owner_only_path', 'test_switched_off', 'test_deleted', 'uncommitted', 'test_switched_off'];
  const given = rules.map((rule, i) => ({ rule, i }));
  const ordered = byImportance(given);
  assert.deepEqual(ordered.map((b) => [b.rule, b.i]), [
    ['test_switched_off', 3], ['test_switched_off', 6], ['test_lines_removed', 1], ['test_deleted', 4],
    ['protected_path', 0], ['owner_only_path', 2], ['uncommitted', 5],
  ]);
  assert.notEqual(ordered, given);
  assert.deepEqual(given.map((b) => b.i), [0, 1, 2, 3, 4, 5, 6]);
});

const OFF_PATH = 'test/z.test.ts'; // after every docs/ file in the diff
const SEEDED = "test('a', () => {});\n";

/** Runs the real checks job on a change to `docs` owner-only files and then a test that it switches off. */
async function checks(t: TestContext, docs: number): Promise<ChecksResult> {
  const remote = makeRemote(); const root = tempDir('vibmngr-order-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const seed = pushCommit(remote.remote, { [OFF_PATH]: SEEDED }, 'A test');
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  const files = Object.fromEntries(Array.from({ length: docs }, (_, i) => [`docs/${String(i).padStart(3, '0')}.md`, 'x\n']));
  for (const [path, text] of Object.entries({ ...files, [OFF_PATH]: `${SEEDED}test.skip('b', () => {});\n` })) {
    mkdirSync(dirname(join(wt.dir, path)), { recursive: true }); writeFileSync(join(wt.dir, path), text);
  }
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'The attempt');
  const payload: ChecksPayload = {
    kind: 'checks', project, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' }, base_sha: seed, head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), timeout_s: 20,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false },
    ownerOnlyGlobs: ['docs/*'], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  };
  return runChecksJob({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  }, payload);
}

test('over the limit, a switched-off test that comes last in the diff is kept, and the attempt says so', async (t) => {
  const result = await checks(t, BLOCK_LIMITS.count + 4);
  assert.equal(result.blocks!.length, BLOCK_LIMITS.count);
  assert.deepEqual(result.blocks!.filter((b) => b.rule === 'test_switched_off').map((b) => b.path), [OFF_PATH]);
  assert.equal(result.detail, '5 more broken rule(s) are not listed.');
  assert.deepEqual(parseResult('checks', result), { ok: true, value: result });

  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock()); const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const claim = (): ClaimedJob => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, r: JobResult) => finishWork(ctx, m.machine_id, job.id, { result: r });
  finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] });
  finish(claim(), result);
  assert.equal(one<{ fail_plain: string }>(s.db, 'SELECT fail_plain FROM attempts').fail_plain,
    "Attempt 1 broke one of the project's rules for changes: it switched tests off or let only some of them run, so it was stopped. It goes back to be redone with all tests running.");
});

test('within the limit the list keeps the order of the diff', async (t) => {
  const result = await checks(t, BLOCK_LIMITS.count - 1);
  assert.deepEqual(result.blocks!.map((b) => b.rule), [...Array(BLOCK_LIMITS.count - 1).fill('owner_only_path'), 'test_switched_off']);
  assert.equal(result.detail, undefined);
});
