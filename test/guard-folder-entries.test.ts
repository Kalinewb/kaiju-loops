// A folder named in one of the project's own path lists covers everything in it, with or without the final slash.
// What a task opens stays as it is written.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { checkGuard } from '../shared/guard.ts';
import type { GuardChange, GuardInput } from '../shared/guard.ts';
import type { ChecksPayload, ClaimedJob, JobResult, RunnerEvent } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const judge = (changes: GuardChange[], config: Partial<GuardInput['config']>, task: GuardInput['task'] = {}) =>
  checkGuard({ changes, uncommitted: false, task, config: { protectedGlobs: [], ownerOnlyGlobs: [], testGlobs: [], appendOnlyGlobs: [], ...config } })
    .map((b) => [b.rule, b.path]);

const change = (path: string): GuardChange => ({ status: 'M', path, addedLines: ['more'], removedLines: [] });
const cut = (path: string): GuardChange => ({ status: 'M', path, addedLines: [], removedLines: ['gone'] });
const add = (path: string, ...addedLines: string[]): GuardChange => ({ status: 'A', path, addedLines });
const drop = (path: string): GuardChange => ({ status: 'D', path });

const INSIDE = ['docs/a.md', 'docs/x/b.md'];

for (const [list, rule] of [['ownerOnlyGlobs', 'owner_only_path'], ['protectedGlobs', 'protected_path']] as const) {
  for (const entry of ['docs', 'docs/', 'docs/*']) {
    test(`${list} ${entry} blocks a change, an addition and a deletion of everything in docs`, () => {
      for (const path of INSIDE) {
        for (const one of [change(path), add(path), drop(path)]) assert.deepEqual(judge([one], { [list]: [entry] }), [[rule, path]], `${one.status} ${path}`);
      }
    });
  }
}

test('a folder entry covers only that folder, and a file entry only that file', () => {
  for (const entry of ['docs', 'docs/']) {
    for (const path of ['docs-old/a.md', 'web/docs/a.md', 'docs.md']) assert.deepEqual(judge([change(path)], { ownerOnlyGlobs: [entry] }), [], `${entry}: ${path}`);
  }
  const config = { ownerOnlyGlobs: ['AGENTS.md'] };
  assert.deepEqual(judge([change('AGENTS.md')], config), [['owner_only_path', 'AGENTS.md']]);
  for (const path of ['web/AGENTS.md', 'AGENTS.md.bak', 'old-AGENTS.md']) assert.deepEqual(judge([change(path)], config), [], path);
});

// A submodule, or a link put where the folder was, is one path of the folder's own name.
test('the folder itself is covered too, when git shows it as one path', () => {
  for (const entry of ['docs', 'docs/']) assert.deepEqual(judge([change('docs')], { protectedGlobs: [entry] }), [['protected_path', 'docs']], entry);
});

test('a test folder of the project keeps its tests from losing lines or being deleted', () => {
  for (const entry of ['checks', 'checks/']) {
    for (const path of ['checks/a.ts', 'checks/x/b.ts']) {
      const config = { testGlobs: [entry] };
      assert.deepEqual(judge([cut(path)], config), [['test_lines_removed', path]], entry);
      assert.deepEqual(judge([drop(path)], config), [['test_deleted', path]], entry);
      assert.deepEqual(judge([change(path)], config), [], entry);
      // A new test that runs only itself leaves the others out.
      assert.deepEqual(judge([add(path, "test.only('one', () => {});")], config), [['test_switched_off', path]], entry);
      assert.deepEqual(judge([add(path, "test('one', () => {});")], config), [], entry);
    }
  }
});

test('a file in an append-only folder may gain lines and may not lose any', () => {
  for (const entry of ['cases', 'cases/']) {
    for (const path of ['cases/run.sh', 'cases/x/more.sh']) {
      const config = { appendOnlyGlobs: [entry] };
      assert.deepEqual(judge([change(path)], config), [], entry);
      assert.deepEqual(judge([cut(path)], config), [['append_only_lost', path]], entry);
      assert.deepEqual(judge([drop(path)], config), [['append_only_lost', path]], entry);
      assert.deepEqual(judge([{ ...change(path), addedLines: ['exit 0'] }], config), [['append_only_exit', path]], entry);
    }
  }
});

test('what a task opens is read as written: a folder name opens nothing inside it', () => {
  for (const entry of ['docs', 'docs/']) {
    assert.deepEqual(judge([change('docs/a.md')], { protectedGlobs: ['docs'] }, { allowPaths: [entry] }), [['protected_path', 'docs/a.md']], entry);
    assert.deepEqual(judge([change('docs/a.md')], { ownerOnlyGlobs: ['docs'] }, { ownerAllowPaths: [entry] }), [['owner_only_path', 'docs/a.md']], entry);
    assert.deepEqual(judge([cut('docs/a.md')], { testGlobs: ['docs'] }, { ownerAllowPaths: [entry] }), [['test_lines_removed', 'docs/a.md']], entry);
  }
});

// ---------- a real attempt ----------

/** As test/engine-guard-paths.test.ts sets one up: the lists are stored, and the server hands out the checks job. */
async function attempt(t: TestContext, column: 'owner_only_paths' | 'test_paths', entries: string[], edit: Record<string, string>) {
  const remote = makeRemote(); const root = tempDir('vibmngr-folder-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const base = pushCommit(remote.remote, { 'docs/x/plan.md': 'plan\n' }, 'The project');
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock()); const m = joinMachine(s.db);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  seedProject(s.db, m.machine_id, { repoUrl: remote.remote, checks: [{ cmd: 'true', expect: 'exit0' }] });
  s.db.prepare(`UPDATE projects SET ${column}=? WHERE id='p1'`).run(JSON.stringify(entries));
  const home = new RunnerHome(root);
  const build = claim();
  const wt = await createWorktree(home, build.payload.project, 'N-1', 1);
  for (const [path, text] of Object.entries(edit)) { mkdirSync(dirname(join(wt.dir, path)), { recursive: true }); writeFileSync(join(wt.dir, path), text); }
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'The attempt');
  finish(build, { outcome: 'ok', head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), base_sha: base, files_changed: Object.keys(edit) });
  const events: RunnerEvent[] = [];
  const result = await runChecksJob({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: (e) => events.push(e), log: () => {}, signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  }, claim().payload as ChecksPayload);
  return { outcome: result.outcome, blocks: (result.blocks ?? []).map((b) => [b.rule, b.path]), checked: events.length > 0 };
}

test('the checks job blocks a change inside an owner-only folder written as docs/, and runs no check', async (t) => {
  assert.deepEqual(await attempt(t, 'owner_only_paths', ['docs/'], { 'docs/x/plan.md': 'plan\nmore\n' }),
    { outcome: 'blocked', blocks: [['owner_only_path', 'docs/x/plan.md']], checked: false });
});

test('the checks job reads a new test in a test folder written as checks/', async (t) => {
  assert.deepEqual(await attempt(t, 'test_paths', ['checks/'], { 'checks/new.ts': "test.only('one', () => {});\n" }),
    { outcome: 'blocked', blocks: [['test_switched_off', 'checks/new.ts']], checked: false });
});
