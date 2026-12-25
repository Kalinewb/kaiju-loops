// A build, a test run or a review that cannot get the code because the server it is kept on does not answer, or does not
// let this computer in, says so to the owner and does not send them to look for a fault of the computer. Triage by cause:
// the same outside failure through each of the three jobs, the failures that only look like it, and on through the real
// server to the question after the last try. Real git and a real bare repository that is moved away.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome, createWorktree, ensureClone } from '../runner/git.ts';
import { runBuild, runChecksJob, runReview } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { BuildPayload, BuildResult, ChecksPayload, ChecksResult, ReviewPayload, ReviewResult } from '../shared/runner-api.ts';
import { clock, one, seedProject } from './helpers/engine.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const SENTENCE = 'The place where the code is kept did not answer, or did not let this computer in, so this computer could not get the code.';
const REVIEW_AGAIN = 'The finished change is kept and will be reviewed again. It does not count against the task.';

type Kind = 'build' | 'checks' | 'review';
const KINDS: readonly Kind[] = ['build', 'checks', 'review'];
/** How each job ends when it could not get the code. */
const OUTCOME: Record<Kind, string> = { build: 'env_failed', checks: 'could_not_run', review: 'env_failed' };

/** A real bare repository, a computer's own folder and the three jobs for one task. */
function world(t: TestContext) {
  const remote = makeRemote(), root = tempDir('vibmngr-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const said: string[] = [];
  /** What the next engineer does in its files, and how that run ends. */
  const engineer = {
    step: (dir: string): RoleResult['state'] => {
      writeFileSync(join(dir, 'built.txt'), 'built\n'); sh(dir, 'add', 'built.txt'); sh(dir, 'commit', '-qm', 'the change');
      return 'ok';
    },
  };
  const adapter = {
    ...fakeAdapter,
    async run(r: RoleRun): Promise<RoleResult> {
      const state = engineer.step(r.cwd);
      const base = { state, text: '', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1, structured: { summary: 'Done.' } };
      return state === 'limit' ? { ...base, limit: { window: 'five_hour' as const, tech: 'test limit' } } : base;
    },
  };
  const env: JobEnv = {
    home, adapters: registryOf([adapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: (text) => said.push(text),
    signal: new AbortController().signal, now: () => Date.now(), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const role = { provider_kind: null, model: null, tier: 'standard' as const, effort: 'medium' as const };
  const task = { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false };
  const base = (n: number) => ({ project, task, attempt: { id: `a${n}`, n, branch: `loop/N-1-a${n}` } });
  const build = (n = 1, more: Partial<BuildPayload> = {}): BuildPayload => ({ kind: 'build', ...base(n), role, last_failure: null, max_seconds: 60, max_usd: null, ...more });
  const checks = (head: string): ChecksPayload => ({
    kind: 'checks', ...base(1), base_sha: remote.seed, head_sha: head, timeout_s: 60,
    ownerOnlyGlobs: [], protectedGlobs: [], testGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  const review = (head: string): ReviewPayload => ({ kind: 'review', ...base(1), role, base_sha: remote.seed, head_sha: head, max_seconds: 60, max_usd: null });
  const run = (kind: Kind, head = remote.seed, on: JobEnv = env): Promise<BuildResult | ChecksResult | ReviewResult> =>
    (kind === 'build' ? runBuild(on, build()) : kind === 'checks' ? runChecksJob(on, checks(head)) : runReview(on, review(head)));
  const gone = `${remote.remote}.moved`;
  return {
    remote, home, project, env, engineer, said, run, build,
    away: () => renameSync(remote.remote, gone),
    back: () => renameSync(gone, remote.remote),
    /** A clone with the built change of attempt 1 in it, as tests and a review find it. Returns the built commit. */
    async built() {
      const wt = await createWorktree(home, project, 'N-1', 1);
      writeFileSync(join(wt.dir, 'built.txt'), 'built\n'); sh(wt.dir, 'add', 'built.txt'); sh(wt.dir, 'commit', '-qm', 'the change');
      return sh(wt.dir, 'rev-parse', 'HEAD');
    },
  };
}

function assertNotFetched(kind: Kind, r: { outcome: string; cause?: string; detail?: string }) {
  assert.deepEqual([r.outcome, r.cause], [OUTCOME[kind], 'code_not_fetched'], JSON.stringify(r));
  assert.match(r.detail!, /^git (fetch|clone) failed: /);
  assert.match(r.detail!, /does not appear to be a git repository|does not exist|Could not read from remote/);
  if (kind === 'build') assert.deepEqual((r as BuildResult).files_changed, []);
  const parsed = parseResult(kind, r);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.equal((parsed.value as { cause?: string }).cause, 'code_not_fetched', 'the server keeps the cause');
}

for (const kind of KINDS) {
  test(`a ${kind} job with a clone there says that the code could not be got`, async (t) => {
    const w = world(t);
    const head = await w.built();
    w.away();
    assertNotFetched(kind, await w.run(kind, head));
    // Git's reason has several lines; in the log it stands on one.
    const lines = w.said.filter((line) => line.startsWith('the code could not be fetched: '));
    assert.equal(lines.length, 1, w.said.join(''));
    assert.match(lines[0]!, /^[^\r\n]+\n$/);
  });

  test(`a ${kind} job whose clone was never made says the same`, async (t) => {
    const w = world(t);
    w.away();
    assertNotFetched(kind, await w.run(kind));
    assert.equal(existsSync(join(w.home.repoDir(w.project), '.git')), false);
  });

  test(`a ${kind} job with a damaged clone, while the address answers, fails as an error with no cause`, async (t) => {
    const w = world(t);
    const head = await w.built();
    writeFileSync(join(w.home.repoDir(w.project), '.git', 'refs', 'remotes', 'origin', 'main'), 'not a commit\n\u0000\u0001');
    const today = await ensureClone(w.home, w.project).then(() => assert.fail('the clone is damaged'), (e: Error) => e.message);
    await assert.rejects(w.run(kind, head), (e: Error) => e.message === today);
    assert.doesNotMatch(w.said.join(''), /could not be fetched/);
  });

  test(`a stopped ${kind} job is not asked about and fails as an error`, async (t) => {
    const w = world(t);
    const head = await w.built();
    w.away();
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(w.run(kind, head, { ...w.env, signal: stop.signal }), /git fetch failed: /);
    assert.doesNotMatch(w.said.join(''), /could not be fetched/);
  });

  test(`a password in the address is in neither the result nor the log of a ${kind} job`, async (t) => {
    const w = world(t);
    const password = 'made-up-Q7Z9X3W5V1J8';
    // Nothing listens on port 1, so the connection is refused at once.
    w.project.repo_url = `http://someone:${password}@127.0.0.1:1/x.git`;
    const r = await w.run(kind);
    assert.deepEqual([r.outcome, (r as { cause?: string }).cause], [OUTCOME[kind], 'code_not_fetched'], JSON.stringify(r));
    assert.ok(!JSON.stringify(r).includes(password), JSON.stringify(r));
    assert.ok(!w.said.join('').includes(password), w.said.join(''));
  });
}

test('a review keeps a known cause and leaves out any other without being refused', () => {
  const taken = (cause: unknown) => {
    const parsed = parseResult('review', { outcome: 'env_failed', cause });
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return (parsed.value as ReviewResult).cause;
  };
  assert.equal(taken('code_not_fetched'), 'code_not_fetched');
  assert.equal(taken('memory'), 'memory');
  for (const cause of ['code_unreachable', 'something_new', 7, null]) assert.equal(taken(cause), undefined);
});

/** The real server, one task, with the jobs of kind `failing` answered by `answer` and those before it passing. */
async function untilAsked(t: TestContext, failing: Kind, answer: object) {
  const s = setup(); t.after(s.close);
  const c = clock(); s.app.engine.now = () => c.now;
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db, c.now).code, name: 'Laptop', cores: 4 } }));
  assert.equal(joined.status, 201, JSON.stringify(joined.json));
  seedProject(s.db, joined.json.machine_id as string, { files: ['one'] });
  const results: Record<string, unknown> = {
    build: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] },
    checks: { outcome: 'passed' },
    review: { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'Fine.' } },
    [failing]: answer,
  };
  const claim = async () => (await s.withToken(joined.json.token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 })).json.job as { id: string; payload: { kind: string; head_sha?: string } } | null;
  const asked = () => one<{ body_plain: string } | undefined>(s.db, 'SELECT body_plain FROM questions');
  const rows = (sql: string) => (s.db.prepare(sql).all() as { p: string | null }[]).flatMap((row) => (row.p ? [row.p] : []));
  const waits: string[] = [], lines: string[] = [], plain: string[] = [];
  /** The wait and the task's stage right after the first failure, before the computer asks for work again. */
  let first: { wait: string; stage: string; open: boolean } | undefined;
  let nextAfterFirst: { kind: string; head_sha?: string } | undefined;
  for (let jobs = 0; !asked() && jobs < 60; jobs++) {
    c.tick(30 * 60_000);
    const job = await claim();
    assert.ok(job, `no job after ${jobs}`);
    if (first && !nextAfterFirst) nextAfterFirst = job.payload;
    const done = await s.withToken(joined.json.token, 'POST', `/api/runner/jobs/${job.id}/finish`, { result: results[job.payload.kind] });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    if (job.payload.kind === failing) {
      first ??= {
        wait: one<{ p: string | null } | undefined>(s.db, "SELECT cause_plain AS p FROM phases WHERE task_id='N-1' AND ended_at IS NULL")?.p ?? '',
        stage: one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage,
        open: one<{ outcome: string | null }>(s.db, 'SELECT outcome FROM attempts ORDER BY n DESC LIMIT 1').outcome === null,
      };
      // The computer asks again at once and is given nothing: the task rests, and its wait says why.
      if (!asked()) { c.tick(1000); assert.equal(await claim(), null, 'it rests first'); }
    }
    // Every plain text as it stands after this job, since a later step replaces some.
    const wait = rows('SELECT cause_plain AS p FROM phases'), line = rows('SELECT text_plain AS p FROM events');
    if (!asked()) { waits.push(...wait); lines.push(...line); }
    plain.push(...wait, ...line, ...rows('SELECT fail_plain AS p FROM attempts'), ...rows('SELECT body_plain AS p FROM questions'));
  }
  const attempt = one<{ fail_plain: string }>(s.db, 'SELECT fail_plain FROM attempts ORDER BY n DESC LIMIT 1');
  assert.ok(asked(), 'a question is asked after the last try');
  return { attempt, question: asked()!, waits, lines, plain, first: first!, nextAfterFirst: nextAfterFirst! };
}

for (const kind of KINDS) {
  test(`through the server, a ${kind} job that cannot get the code is told so everywhere the owner reads`, async (t) => {
    const w = world(t);
    const head = await w.built();
    w.away();
    const result = await w.run(kind, head);
    const { attempt, question, waits, lines, plain, first, nextAfterFirst } = await untilAsked(t, kind, result);
    for (const [where, texts] of [['wait', waits], ['history', lines]] as const) {
      assert.ok(texts.some((text) => text.startsWith(SENTENCE)), `${where}: ${texts.join(' | ')}`);
    }
    assert.ok(attempt.fail_plain.startsWith(SENTENCE), attempt.fail_plain);
    assert.ok(question.body_plain.startsWith(SENTENCE), question.body_plain);
    for (const text of plain) assert.doesNotMatch(text, /Something on the computer went wrong|could not be finished/);
    if (kind === 'build') return;
    // The finished change is kept: the same step is asked for again, on the same commit.
    const stage = kind === 'checks' ? 'tests' : 'review';
    assert.deepEqual([first.stage, first.open], [stage, true]);
    assert.deepEqual([nextAfterFirst.kind, nextAfterFirst.head_sha], [kind, 'abc1234']);
    assert.ok(first.wait.startsWith(`${SENTENCE} The change is finished and kept, and only the ${stage === 'tests' ? 'tests run' : 'review runs'} again at `), first.wait);
    if (kind === 'review') assert.ok(lines.includes(`${SENTENCE} ${REVIEW_AGAIN}`), lines.join(' | '));
  });
}

test('once the repository is back, the same build works and one asked to go on from kept work still finds it', async (t) => {
  const w = world(t);
  const work = w.engineer.step;
  // Attempt 1 is cut off by a usage limit with a file it had not committed.
  w.engineer.step = (dir) => { writeFileSync(join(dir, 'half.txt'), 'half done\n'); return 'limit'; };
  assert.equal((await runBuild(w.env, w.build(1))).outcome, 'limit');

  w.away();
  assertNotFetched('build', await runBuild(w.env, w.build(2, { resume: true })));
  w.back();

  let found = '';
  w.engineer.step = (dir) => { found = readFileSync(join(dir, 'half.txt'), 'utf8'); return work(dir); };
  const r = await runBuild(w.env, w.build(3, { resume: true }));
  assert.deepEqual([r.outcome, r.resumed, found], ['ok', true, 'half done\n'], JSON.stringify(r));

  // And a plain build that failed works when it is run again.
  w.engineer.step = work;
  w.away();
  assertNotFetched('build', await runBuild(w.env, w.build(4)));
  w.back();
  assert.equal((await runBuild(w.env, w.build(4))).outcome, 'ok');
});
