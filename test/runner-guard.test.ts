// The change rules on every attempt: the runner reads the attempt from a real repository and refuses it before any
// check runs, and the engine sends the task back with what must be put right.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { readGuardInput } from '../runner/guard-facts.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { claimWork } from '../server/engine/claim.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import { finishWork } from '../server/engine/report.ts';
import { BLOCK_LIMITS, parseResult } from '../shared/runner-api.ts';
import type { BuildPayload, ChecksPayload, ChecksResult, ClaimedJob, JobResult, RunnerEvent } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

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

// ---------- the runner, on a real repository ----------

test('a clean change passes and runs its checks: new code, a new test, and lines added to an old one', async (t) => {
  const a = await attempt(t, write({ 'src/app.ts': 'one\n2\n', 'test/b.test.ts': 'new\n', 'test/a.test.ts': `${SEED['test/a.test.ts']}more\n`, 'UPSTREAM-LEDGER.md': 'row\nrow 2\n' }));
  assert.deepEqual(await a.outcome(), { result: { outcome: 'passed' }, checked: true });
});

test('a deleted test is blocked, and no check runs', async (t) => {
  const a = await attempt(t, (dir) => rmSync(join(dir, 'test/a.test.ts')));
  const { result, checked } = await a.outcome();
  assert.deepEqual(result, { outcome: 'blocked', blocks: [{ rule: 'test_deleted', path: 'test/a.test.ts', tech: 'existing test deleted: test/a.test.ts' }] });
  assert.equal(checked, false);
  assert.match(a.log.join(''), /existing test deleted: test\/a\.test\.ts/);
  assert.equal(existsSync(a.wt.dir), false, 'the worktree went');
  assert.match(sh(join(a.root, 'repos', 'N'), 'for-each-ref', 'refs/attempts'), new RegExp(a.head), 'and the commits were kept');
});

test('a test that is moved away counts as deleted', async (t) => {
  const a = await attempt(t, (dir) => sh(dir, 'mv', 'test/a.test.ts', 'src/a.ts'));
  const { result, checked } = await a.outcome();
  assert.deepEqual(broke(result), [['test_deleted', 'test/a.test.ts']]); assert.equal(checked, false);
});

test('a removed line that starts with a dash is a lost line, and the file headers are not', async (t) => {
  const a = await attempt(t, write({ 'test/a.test.ts': 'first\n++ another\nlast\n' }));
  const { result, checked } = await a.outcome();
  assert.equal(result.outcome, 'blocked'); assert.equal(checked, false);
  assert.deepEqual(result.blocks, [{ rule: 'test_lines_removed', path: 'test/a.test.ts', tech: 'existing test lost 1 line(s): test/a.test.ts\n  lost: -- a note' }]);
});

test('an owner-only path is blocked, and no check runs', async (t) => {
  const a = await attempt(t, write({ 'docs/PLAN.md': 'plan\nmore\n' }));
  const { result, checked } = await a.outcome();
  assert.deepEqual(result, { outcome: 'blocked', blocks: [{ rule: 'owner_only_path', path: 'docs/PLAN.md', tech: 'owner-only path changed (M): docs/PLAN.md' }] });
  assert.equal(checked, false);
});

test('a path with a space and non-ASCII letters is reported as it is, with its lost line', async (t) => {
  const a = await attempt(t, write({ [ODD]: 'eins\n' }));
  const { result, checked } = await a.outcome();
  assert.deepEqual(result.blocks, [{ rule: 'test_lines_removed', path: ODD, tech: `existing test lost 1 line(s): ${ODD}\n  lost: zwei` }]);
  assert.equal(checked, false);
});

test('a file named like a pattern is judged by its own lines', async (t) => {
  const a = await attempt(t, write({ 'test/[ab]*.txt': 'x\n', 'test/b1.txt': 'kept\n' }));
  write({ 'test/[ab]*.txt': 'x\ny\n', 'test/b1.txt': 'gone\n' })(a.wt.dir);
  sh(a.wt.dir, 'commit', '-q', '-a', '-m', 'more');
  const { changes } = await readGuardInput(a.wt.dir, sh(a.wt.dir, 'rev-parse', 'HEAD'), { ...a.payload, base_sha: a.head });
  assert.deepEqual(changes, [
    { status: 'M', path: 'test/[ab]*.txt', removedLines: [], addedLines: ['y'] },
    { status: 'M', path: 'test/b1.txt', removedLines: ['kept'], addedLines: ['gone'] },
  ]);
});

test('a changed test whose name is not valid text is blocked, because git cannot be asked for its lines', async (t) => {
  const name = (dir: string) => Buffer.concat([Buffer.from(join(dir, 'test/')), Buffer.from([0x66, 0xff]), Buffer.from('.txt')]);
  const a = await attempt(t, (dir) => writeFileSync(name(dir), 'one\ntwo\n'));
  writeFileSync(name(a.wt.dir), 'one\n'); sh(a.wt.dir, 'commit', '-q', '-a', '-m', 'more');
  const { result, checked } = await a.outcome({ ...a.payload, base_sha: a.head, head_sha: sh(a.wt.dir, 'rev-parse', 'HEAD') });
  assert.deepEqual(broke(result), [['test_lines_removed', 'test/f\ufffd.txt']]); assert.equal(checked, false);
});

test('allow_test_edits permits the test change, and the checks run', async (t) => {
  const a = await attempt(t, (dir) => { write({ 'test/a.test.ts': 'rewritten\n' })(dir); rmSync(join(dir, ODD)); });
  const task = { ...a.payload.task, allow_test_edits: true };
  assert.deepEqual(await a.outcome({ ...a.payload, task }), { result: { outcome: 'passed' }, checked: true });
});

test('an unknown base does not pass: the job could not run, and no check runs', async (t) => {
  const a = await attempt(t, write({ 'src/app.ts': 'x\n' }));
  const { result, checked } = await a.outcome({ ...a.payload, base_sha: 'deadbeef'.repeat(5) });
  assert.equal(result.outcome, 'could_not_run'); assert.match(result.detail!, /rev-parse failed/); assert.equal(checked, false);
  assert.ok(parseResult('checks', result).ok);
});

test('a job that does not say which paths are protected does not pass either', async (t) => {
  const a = await attempt(t, write({ 'src/app.ts': 'x\n' }));
  const { testGlobs: _, ...old } = a.payload;
  const { result, checked } = await a.outcome(old as ChecksPayload);
  assert.equal(result.outcome, 'could_not_run'); assert.equal(checked, false);
});

test('without a base the attempt is compared with where it left the main line, not with its tip', async (t) => {
  const a = await attempt(t, write({ 'src/app.ts': 'x\n' }));
  pushCommit(a.remote.remote, { 'test/newer.test.ts': 'someone else\n' }, 'The main line moves on');
  assert.deepEqual(await a.outcome({ ...a.payload, base_sha: '' }), { result: { outcome: 'passed' }, checked: true });

  const b = await attempt(t, (dir) => rmSync(join(dir, 'test/a.test.ts')));
  assert.deepEqual(broke((await b.outcome({ ...b.payload, base_sha: '' })).result), [['test_deleted', 'test/a.test.ts']]);
});

test('a changed binary test, and a ledger that became binary, are blocked: what they lost cannot be seen', async (t) => {
  const a = await attempt(t, write({ 'test/data.bin': 'a\0c\n', 'UPSTREAM-LEDGER.md': 'row\nrow\0\n', 'src/logo.bin': 'x\0' }));
  const { result, checked } = await a.outcome();
  assert.deepEqual(broke(result), [['ledger_removed', 'UPSTREAM-LEDGER.md'], ['test_lines_removed', 'test/data.bin']]); assert.equal(checked, false);
});

test('git settings and attributes of the repository cannot hide a lost line', async (t) => {
  const a = await attempt(t, write({ 'test/a.test.ts': 'first\n', '.gitattributes': '*.ts diff=hide\n' }));
  for (const [key, value] of [['diff.external', 'true'], ['diff.hide.command', 'true'], ['diff.hide.textconv', 'true'], ['color.diff', 'always'], ['diff.noprefix', 'true'], ['diff.interHunkContext', '9']]) sh(a.wt.dir, 'config', key, value);
  // A replacement would make the base look like the attempt itself.
  sh(a.wt.dir, 'replace', a.seed, a.head);
  const { result } = await a.outcome();
  assert.deepEqual(broke(result), [['test_lines_removed', 'test/a.test.ts']]);
  assert.match(result.blocks![0].tech, /lost 3 line\(s\)/);
});

test('a test that became a link lost its lines; a change of rights alone lost none', async (t) => {
  const a = await attempt(t, (dir) => {
    rmSync(join(dir, 'test/a.test.ts')); symlinkSync('../src/app.ts', join(dir, 'test/a.test.ts'));
    chmodSync(join(dir, ODD), 0o755);
  });
  const { result } = await a.outcome();
  assert.deepEqual(broke(result), [['test_lines_removed', 'test/a.test.ts']]);
  assert.match(result.blocks![0].tech, /lost 4 line\(s\)/);
});

test('text put after a last line that had no line end does not count as losing that line', async (t) => {
  const a = await attempt(t, write({ 'test/open.txt': 'alpha\nomega\nnew\n' }));
  assert.equal((await a.outcome()).result.outcome, 'passed');
  const b = await attempt(t, write({ 'test/open.txt': 'alpha\nnew\n' }));
  assert.match((await b.outcome()).result.blocks![0].tech, /lost 1 line\(s\): test\/open\.txt\n {2}lost: omega$/);
});

test('a new version in a manifest is blocked, any other change of it is not', async (t) => {
  const a = await attempt(t, write({ 'manifest.json': '{"version":"1.0.1","name":"x"}\n', 'plugin/manifest.json': '{"version":"0.1.0"}\n' }));
  const { result } = await a.outcome();
  assert.deepEqual(result.blocks, [{ rule: 'version_changed', path: 'manifest.json', tech: 'version changed in manifest.json: 1.0.0 -> 1.0.1' }]);
  const b = await attempt(t, write({ 'manifest.json': '{"version":"1.0.0","name":"y"}\n' }));
  assert.equal((await b.outcome()).result.outcome, 'passed');
});

test('a tracked file left uncommitted is blocked; an untracked one is not', async (t) => {
  const a = await attempt(t, write({ 'src/app.ts': 'x\n' }));
  writeFileSync(join(a.wt.dir, 'src/app.ts'), 'left over\n');
  assert.deepEqual((await a.outcome()).result.blocks, [{ rule: 'uncommitted', tech: 'uncommitted changes left in the worktree' }]);
  const b = await attempt(t, write({ 'src/app.ts': 'x\n' }));
  writeFileSync(join(b.wt.dir, 'notes.txt'), 'mine\n');
  assert.equal((await b.outcome()).result.outcome, 'passed');
});

test('a change that breaks very many rules is cut to what the server accepts, and says so', async (t) => {
  const many = Object.fromEntries(Array.from({ length: BLOCK_LIMITS.count + 7 }, (_, i) => [`docs/${i}.md`, 'x\n']));
  const a = await attempt(t, write(many));
  const { result } = await a.outcome();
  assert.equal(result.blocks!.length, BLOCK_LIMITS.count); assert.match(result.detail!, /^7 more/);
  assert.deepEqual(parseResult('checks', result), { ok: true, value: result });
});

// ---------- the server's side ----------

test('the server takes a blocked result only in its shape and within its limits', () => {
  const block = { rule: 'test_deleted', path: 'test/a', tech: 'existing test deleted: test/a' };
  const parse = (blocks: unknown) => parseResult('checks', { outcome: 'blocked', blocks });
  assert.deepEqual(parse([{ ...block, extra: 1 }, { rule: 'uncommitted', tech: 'left over' }]), { ok: true, value: { outcome: 'blocked', blocks: [block, { rule: 'uncommitted', tech: 'left over' }] } });
  const bad: unknown[] = [
    undefined, [], 'x', [null], Array(BLOCK_LIMITS.count + 1).fill(block), [{ ...block, rule: '' }], [{ ...block, rule: 'r'.repeat(BLOCK_LIMITS.rule + 1) }],
    [{ ...block, path: 1 }], [{ ...block, path: 'p'.repeat(BLOCK_LIMITS.path + 1) }], [{ ...block, tech: undefined }], [{ ...block, tech: 't'.repeat(BLOCK_LIMITS.tech + 1) }],
  ];
  for (const blocks of bad) assert.equal(parse(blocks).ok, false, JSON.stringify(blocks)?.slice(0, 80));
});

const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
function world() {
  const s = setup(); const ctx = makeCtx(s.db, clock()); const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  return { s, claim, finish };
}

test('the checks job carries the base, the owner-only paths of the project and where tests are', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE projects SET owner_only_paths=? WHERE id='p1'").run(JSON.stringify(['AGENTS.md', 'docs/*']));
  w.finish(w.claim(), BUILD_OK);
  const p = w.claim().payload as ChecksPayload;
  assert.equal(p.kind, 'checks'); assert.equal(p.base_sha, 'def5678'); assert.equal(p.head_sha, 'abc1234');
  assert.deepEqual(p.ownerOnlyGlobs, ['AGENTS.md', 'docs/*']);
  assert.deepEqual(p.testGlobs, ['test/*', 'tests/*', '*/test/*', '*/tests/*', 'dev/tests/*', '*.test.*', '*.spec.*', '*_test.*']);
  assert.deepEqual([p.protectedGlobs, p.appendOnlyGlobs, p.allowPaths, p.ownerAllowPaths], [[], [], [], []]);
});

test('a blocked attempt puts the task back to ready, counted, in both wordings, and the next engineer is told every block', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim(), BUILD_OK);
  w.finish(w.claim(), { outcome: 'blocked', detail: '3 more broken rule(s) are not listed.', blocks: [
    { rule: 'test_lines_removed', path: 'test/a.test.ts', tech: 'existing test lost 1 line(s): test/a.test.ts\n  lost: -- a note' },
    { rule: 'owner_only_path', path: 'AGENTS.md', tech: 'owner-only path changed (M): AGENTS.md' },
  ] });
  const task = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.equal(task.stage, 'ready'); assert.equal(task.attempts_count, 1);
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'guard_blocked'); assert.equal(a.counted, 1); assert.equal(a.fail_code, 'guard_blocked'); assert.equal(a.fail_plain_by, 'template');
  assert.equal(a.fail_tech, 'Attempt 1 refused by the change rules: test_lines_removed (test/a.test.ts)');
  assert.match(a.fail_plain, /^Attempt 1 broke one of the project's rules for changes/); assert.doesNotMatch(a.fail_plain, /test_lines|a\.test/);
  const moved = one<any>(w.s.db, "SELECT * FROM events WHERE kind='moved'");
  assert.equal(moved.text_tech, a.fail_tech); assert.equal(moved.text_plain, a.fail_plain);
  assert.equal(one<any>(w.s.db, 'SELECT phase FROM phases WHERE ended_at IS NULL').phase, 'waiting_start');

  const next = w.claim().payload as BuildPayload;
  assert.equal(next.kind, 'build'); assert.equal(next.attempt.n, 2);
  for (const said of ['existing test lost 1 line(s): test/a.test.ts\n  lost: -- a note', 'owner-only path changed (M): AGENTS.md', '3 more broken rule(s)']) assert.ok(next.last_failure!.includes(said), said);
});

test('when the blocks are many and long, every one is still named to the next engineer', (t) => {
  const w = world(); t.after(w.s.close);
  w.finish(w.claim(), BUILD_OK);
  const lost = Array.from({ length: 8 }, () => `\n  lost: ${'x'.repeat(200)}`).join('');
  w.finish(w.claim(), { outcome: 'blocked', blocks: Array.from({ length: BLOCK_LIMITS.count }, (_, i) => ({ rule: 'test_lines_removed', path: `test/${i}.ts`, tech: `existing test lost 8 line(s): test/${i}.ts${lost}` })) });
  const said = (w.claim().payload as BuildPayload).last_failure!;
  for (let i = 0; i < BLOCK_LIMITS.count; i++) assert.ok(said.includes(`: test/${i}.ts`), `block ${i}`);
  assert.ok(said.includes('  lost: xxx')); assert.ok(said.length <= 20_000);
});
