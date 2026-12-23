// The path lists a project and a task store for the change rules: the server sends them with the checks job, and the
// runner holds the attempt on a real repository against them.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { claimWork } from '../server/engine/claim.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { finishWork } from '../server/engine/report.ts';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import type { ChecksPayload, ClaimedJob, JobResult, RunnerEvent } from '../shared/runner-api.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const SEED = {
  'vendor/lib.js': 'one\n',
  'LICENSE': 'terms\n',
  'run-all.sh': 'case one\ncase two\n',
  'checks/old.sh': 'case one\ncase two\n',
  'test/a.test.ts': 'first\nlast\n',
};

type Column = 'owner_only_paths' | 'protected_paths' | 'test_paths' | 'append_only_paths';
type TaskColumn = 'allow_paths' | 'owner_allow_paths';
/** Lists are stored as JSON; a text is stored as it is, to put a bad value there. */
interface Stored { project?: Partial<Record<Column, string[] | string>>; task?: Partial<Record<TaskColumn, string[] | string>> }

function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c); const m = joinMachine(s.db);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  return { s, c, ctx, m, claim, finish };
}

/**
 * Stores the lists, lets the server hand out a build, does `edit` as the engineer in a real worktree, and runs the
 * checks job that the server then hands out. A null text in `edit` deletes the file.
 */
async function attempt(t: TestContext, stored: Stored, edit: Record<string, string | null>) {
  const remote = makeRemote(); const root = tempDir('vibmngr-paths-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const base = pushCommit(remote.remote, SEED, 'The project');
  const w = world(t);
  seedProject(w.s.db, w.m.machine_id, { repoUrl: remote.remote, checks: [{ cmd: 'true', expect: 'exit0' }] });
  for (const [table, id, lists] of [['projects', 'p1', stored.project], ['tasks', 'N-1', stored.task]] as const) {
    for (const [column, value] of Object.entries(lists ?? {})) w.s.db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(typeof value === 'string' ? value : JSON.stringify(value), id);
  }
  const home = new RunnerHome(root);
  const build = w.claim();
  const wt = await createWorktree(home, build.payload.project, 'N-1', 1);
  for (const [path, text] of Object.entries(edit)) {
    if (text === null) rmSync(join(wt.dir, path));
    else { mkdirSync(dirname(join(wt.dir, path)), { recursive: true }); writeFileSync(join(wt.dir, path), text); }
  }
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'The attempt');
  w.finish(build, { outcome: 'ok', head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), base_sha: base, files_changed: Object.keys(edit) });
  const job = w.claim();
  const events: RunnerEvent[] = [];
  const result = await runChecksJob({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: (e) => events.push(e), log: () => {}, signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  }, job.payload as ChecksPayload);
  return { ...w, job, payload: job.payload as ChecksPayload, result, checked: events.length > 0 };
}

const broke = (r: { blocks?: { rule: string; path?: string }[] }) => (r.blocks ?? []).map((b) => [b.rule, b.path]);
type Attempt = Awaited<ReturnType<typeof attempt>>;
const passed = (a: Attempt) => { assert.deepEqual(a.result, { outcome: 'passed' }); assert.equal(a.checked, true); };
const blocked = (a: Attempt, want: string[][]) => { assert.equal(a.result.outcome, 'blocked'); assert.deepEqual(broke(a.result), want); assert.equal(a.checked, false, 'no check ran'); };

test('the checks job carries every list of the project and the task, and test paths add to the usual ones', async (t) => {
  const a = await attempt(t, {
    project: { owner_only_paths: ['LICENSE'], protected_paths: ['vendor/*'], test_paths: ['checks/*'], append_only_paths: ['run-all.sh'] },
    task: { allow_paths: ['vendor/lib.js'], owner_allow_paths: ['LICENSE'] },
  }, { 'src/app.ts': 'x\n' });
  const p = a.payload;
  assert.deepEqual(p.ownerOnlyGlobs, ['LICENSE']);
  assert.deepEqual(p.protectedGlobs, ['vendor/*']);
  assert.deepEqual(p.testGlobs, [...DEFAULT_TEST_GLOBS, 'checks/*']);
  assert.deepEqual(p.appendOnlyGlobs, ['run-all.sh']);
  assert.deepEqual(p.allowPaths, ['vendor/lib.js']);
  assert.deepEqual(p.ownerAllowPaths, ['LICENSE']);
  passed(a);
});

test('a protected path blocks, unless the task opens it', async (t) => {
  const project = { protected_paths: ['vendor/*'] };
  const edit = { 'vendor/lib.js': 'two\n' };
  blocked(await attempt(t, { project }, edit), [['protected_path', 'vendor/lib.js']]);
  passed(await attempt(t, { project, task: { allow_paths: ['vendor/*'] } }, edit));
});

test('an owner-only path stays blocked with allow_paths, and passes with owner_allow_paths', async (t) => {
  const project = { owner_only_paths: ['LICENSE'] };
  const edit = { 'LICENSE': 'other terms\n' };
  blocked(await attempt(t, { project, task: { allow_paths: ['LICENSE', '*'] } }, edit), [['owner_only_path', 'LICENSE']]);
  passed(await attempt(t, { project, task: { owner_allow_paths: ['LICENSE'] } }, edit));
});

test('an append-only file may gain lines but not lose them', async (t) => {
  const project = { append_only_paths: ['run-all.sh'] };
  passed(await attempt(t, { project }, { 'run-all.sh': `${SEED['run-all.sh']}case three\n` }));
  blocked(await attempt(t, { project }, { 'run-all.sh': 'case one\ncase three\n' }), [['append_only_lost', 'run-all.sh']]);
});

test('an extra test path protects the tests there, and the usual test paths still apply', async (t) => {
  const cut = { 'checks/old.sh': 'case one\n' };
  passed(await attempt(t, {}, cut));
  const project = { test_paths: ['checks/*'] };
  blocked(await attempt(t, { project }, cut), [['test_lines_removed', 'checks/old.sh']]);
  blocked(await attempt(t, { project }, { 'test/a.test.ts': null }), [['test_deleted', 'test/a.test.ts']]);
});

// Valid JSON, so the data takes it, but not a list of text.
const BAD = ['{}', '"vendor/*"', 'null', '["vendor/*",1]'];
const LISTS = [
  ['project', 'owner_only_paths', 'ownerOnlyGlobs'], ['project', 'protected_paths', 'protectedGlobs'], ['project', 'test_paths', 'testGlobs'],
  ['project', 'append_only_paths', 'appendOnlyGlobs'], ['task', 'allow_paths', 'allowPaths'], ['task', 'owner_allow_paths', 'ownerAllowPaths'],
] as const;

for (const [of, column, name] of LISTS) {
  test(`a stored ${column} that is not a list of text fails the job and never counts as empty`, async (t) => {
    for (const value of column === 'protected_paths' || column === 'test_paths' ? BAD : BAD.slice(0, 1)) {
      const a = await attempt(t, { [of]: { [column]: value } }, { 'vendor/lib.js': 'two\n' });
      assert.equal(a.result.outcome, 'could_not_run', value);
      assert.ok(a.result.detail!.includes(`${name} is not a list of text`), a.result.detail);
      assert.equal(a.checked, false, value);

      // The tests are run again up to the cap; the run after that ends the attempt.
      a.finish(a.job, a.result);
      for (let i = 0; i < ENV_FAILED_CAP; i++) {
        assert.equal(one<{ outcome: string | null }>(a.s.db, 'SELECT outcome FROM attempts').outcome, null, 'the change is kept');
        a.c.tick(10 * 60_000);
        a.finish(a.claim(), a.result);
      }
      const stored = one<{ outcome: string; fail_tech: string; fail_plain: string }>(a.s.db, 'SELECT outcome, fail_tech, fail_plain FROM attempts');
      assert.equal(stored.outcome, 'env_failed');
      assert.match(stored.fail_tech, /is not a list of text/);
      assert.doesNotMatch(stored.fail_plain, /Globs|_paths|list of text/);
    }
  });
}

test('the data refuses a path list that is not JSON', (t) => {
  const w = world(t); seedProject(w.s.db, w.m.machine_id);
  for (const [of, column] of LISTS.slice(1)) {
    assert.throws(() => w.s.db.prepare(`UPDATE ${of}s SET ${column}=?`).run('vendor/*'), /CHECK/, column);
    assert.throws(() => w.s.db.prepare(`UPDATE ${of}s SET ${column}=NULL`).run(), /NOT NULL/, column);
  }
});

test('neither a runner result nor a product manager answer can open an owner-only path', (t) => {
  const w = world(t); seedProject(w.s.db, w.m.machine_id);
  const smuggled = { allow_paths: ['*'], owner_allow_paths: ['*'], allowPaths: ['*'], ownerAllowPaths: ['*'] };
  w.finish(w.claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [], ...smuggled } as JobResult);
  w.finish(w.claim(), { outcome: 'passed', ...smuggled } as JobResult);

  addTask(w.s.db, 'N-2', 2, { stage: 'triage' });
  const answer = applyTriage(w.ctx, 'N-2', {
    decision: 'now', size: 'S', risk: 'low', priority: 'medium', priority_reason: 'Small and useful.', checks: [], files: ['src/*'], ...smuggled,
  });
  assert.equal(answer.ok, true);

  for (const id of ['N-1', 'N-2']) {
    assert.deepEqual({ ...one<object>(w.s.db, 'SELECT allow_paths, owner_allow_paths FROM tasks WHERE id=?', id) }, { allow_paths: '[]', owner_allow_paths: '[]' }, id);
  }
});
