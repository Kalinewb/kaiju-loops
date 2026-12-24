// A build that is cut off (a usage limit, its time or money running out, a runner that is closing, a computer that stops
// answering) keeps its work, committed or not, and the next attempt goes on from it. Every other end starts clean. A real
// server, a real runner and real git; only what the engineer does in its files is written by the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun, RunState } from '../runner/adapters/types.ts';
import { commitUnfinished, git, pruneAttemptRefs } from '../runner/git.ts';
import { words } from '../shared/words.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { addTask, all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const CUT_SENTENCES = /An earlier try at this task was cut off, and its unfinished work is in your files.*It was never tested, so check it/s;
const DAY = 24 * 60 * 60 * 1000;

/** What one build run does in its files, and how it ends. */
type Step = (dir: string, r: RoleRun) => RunState | { needsYou: string } | Promise<RunState | { needsYou: string }>;
/** What the run found when it started. */
interface Seen { prompt: string; head: string; status: string; files: Record<string, string | null> }
const WATCHED = ['committed.txt', 'README.md', 'fresh/new.txt', 'old.txt', 'ignored.log', 'shared.txt', 'mine.txt', 'bad.txt', 'secret/key.txt', 'one.txt', 'two.txt', 'three.txt'];

const put = (dir: string, path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
const commit = (dir: string, message: string) => { sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', message); };

/** Committed, changed, new, deleted and ignored files: all a cut-off run can leave behind. */
function halfDone(dir: string) {
  put(dir, 'committed.txt', 'committed by the first try\n'); commit(dir, 'First part');
  appendFileSync(join(dir, 'README.md'), 'changed but not committed\n');
  put(dir, 'fresh/new.txt', 'new and not committed\n');
  rmSync(join(dir, 'old.txt'));
  put(dir, 'ignored.log', 'named in .gitignore\n');
}

async function world(t: { after(fn: () => unknown): void }) {
  const s = setup();
  const remote = makeRemote();
  pushCommit(remote.remote, { '.gitignore': 'ignored.log\n', 'old.txt': 'old\n', 'shared.txt': 'main\n' }, 'Files to work on');
  const home = tempDir('vibmngr-resume-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const steps: Step[] = [];
  const seen: Seen[] = [];
  const reviews: string[] = [];
  const review = { pass: true, before: undefined as undefined | (() => void) };
  const adapter = {
    ...fakeAdapter,
    async run(r: RoleRun): Promise<RoleResult> {
      const base = { text: '', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
      if ((r.output?.schema as { title?: string }).title === 'review') {
        reviews.push(r.prompt);
        review.before?.();
        const pass = review.pass; review.pass = true;
        return { ...base, state: 'ok', structured: { pass, summary: 'Reviewed.', findings: pass ? [] : [{ severity: 'blocking', text: 'Not right.' }] } };
      }
      seen.push({
        prompt: r.prompt, head: sh(r.cwd, 'rev-parse', 'HEAD'), status: sh(r.cwd, 'status', '--porcelain'),
        files: Object.fromEntries(WATCHED.map((p) => [p, existsSync(join(r.cwd, p)) ? readFileSync(join(r.cwd, p), 'utf8') : null])),
      });
      const step = steps.shift();
      assert.ok(step, 'a build run that the test did not expect');
      const end = await step(r.cwd, r);
      if (typeof end !== 'string') return { ...base, state: 'ok', structured: { summary: end.needsYou, needs_you: end.needsYou } };
      return { ...base, state: end, structured: { summary: 'Done.' }, ...(end === 'limit' ? { limit: { window: 'five_hour' as const, tech: 'test limit' } } : {}) };
    },
  };

  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', pollMs: 20, adapters: registryOf([adapter]) };
  config.sandbox = { available: () => false, allowUnsandboxed: true };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, checks: [{ cmd: 'test ! -f bad.txt', expect: 'exit0' }], maxAttempts: 20 });
  const runners = [new Runner(config)];
  t.after(async () => {
    for (const r of runners) await r.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  const repo = join(home, 'repos', 'N');

  const w = {
    s, remote, home, repo, config, steps, seen, reviews, review,
    runner: () => runners.at(-1)!,
    newRunner: () => { runners.push(new Runner(config)); },
    /** Lets every wait that is over in real life be over now (a usage limit, the rest after a failure of the machine). */
    rest: () => { s.db.exec(`UPDATE attempts SET ended_at = ended_at - ${DAY}; UPDATE jobs SET ended_at = ended_at - ${DAY}`); },
    /** One job, whatever is next. */
    async job() { w.rest(); assert.equal(await w.runner().runOnce(), true, 'there was a job'); },
    /** The next build, which must be the one `step` describes. */
    async build(step: Step) { steps.push(step); await w.job(); assert.equal(steps.length, 0, 'the job was a build'); },
    payload: () => JSON.parse(one<{ payload: string }>(s.db, "SELECT payload FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").payload) as BuildPayload,
    kept: (task = 'N-1') => sh(repo, 'for-each-ref', '--format=%(refname)', `refs/attempts/${task}/`).split('\n').filter(Boolean),
    attempts: () => all<{ n: number; outcome: string | null }>(s.db, "SELECT n, outcome FROM attempts WHERE task_id='N-1' ORDER BY n").map((a) => a.outcome),
    stories: () => all<{ text_tech: string; text_plain: string; data: string }>(s.db, "SELECT text_tech, text_plain, data FROM events WHERE task_id='N-1' AND text_code='work_resumed' ORDER BY at, rowid"),
    log: () => { const j = one<{ id: string }>(s.db, "SELECT id FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1"); return readFileSync(join(s.dir, 'logs', j.id, 'job.log'), 'utf8'); },
  };
  return w;
}

/** The files the first try left are all in the files the run started with, and only the ignored one is not. */
function assertWentOn(w: Awaited<ReturnType<typeof world>>, run: Seen) {
  assert.equal(run.files['committed.txt'], 'committed by the first try\n');
  assert.match(run.files['README.md']!, /changed but not committed/);
  assert.equal(run.files['fresh/new.txt'], 'new and not committed\n');
  assert.equal(run.files['old.txt'], null, 'the deleted file stays deleted');
  assert.equal(run.files['ignored.log'], null, 'an ignored file is not kept');
  assert.equal(run.head, sh(w.remote.remote, 'rev-parse', 'main'), 'the work lies on the main line, not committed');
  assert.deepEqual(run.status.split('\n').map((l) => l.slice(3)).sort(), ['README.md', 'committed.txt', 'fresh/new.txt', 'old.txt']);
  assert.match(run.prompt, CUT_SENTENCES);
  assert.doesNotMatch(run.prompt, /The last attempt failed/);
}

for (const state of ['limit', 'timeout', 'budget'] as const) {
  test(`after "${state}" the next attempt has the committed, changed, new and deleted files, and no ignored one`, async (t) => {
    const w = await world(t);
    await w.build((dir) => { halfDone(dir); return state; });
    const [ref] = w.kept();
    assert.ok(ref, 'the work is kept');
    assert.equal(sh(w.repo, 'log', '-1', '--format=%s', ref), 'Unfinished work on N-1');
    assert.equal(sh(w.repo, 'ls-tree', '-r', '--name-only', ref).includes('ignored.log'), false, 'an ignored file is not committed');

    await w.build(() => 'error');
    assert.equal(w.payload().resume, true);
    assertWentOn(w, w.seen[1]);
    assert.ok(w.kept().includes(ref), 'the kept work stays kept');
    assert.match(w.log(), /going on from the unfinished work of the last attempt/);
    const [story] = w.stories();
    assert.equal(story.text_plain, 'It goes on from where the last try was cut off.');
    assert.equal(story.text_tech, words('work_resumed', { n: 2 }).tech);
    assert.deepEqual(JSON.parse(story.data), { attempt: 2 });
  });
}

test('after a runner that was closing during a build, the next runner goes on from its work', async (t) => {
  const w = await world(t);
  let began!: () => void;
  const started = new Promise<void>((done) => { began = done; });
  w.steps.push(async (dir, r) => {
    halfDone(dir); began();
    await new Promise((done) => r.signal.addEventListener('abort', done, { once: true }));
    return 'aborted' as const;
  });
  const job = await w.runner().claimOne();
  await started;
  await w.runner().stop();
  await job!.done;
  assert.deepEqual(w.attempts(), ['stopped']);

  w.newRunner();
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true);
  assertWentOn(w, w.seen[1]);
});

test('the change that is held against the rules, tested, reviewed and merged holds both the old part and the new one', async (t) => {
  const w = await world(t);
  await w.build((dir) => { halfDone(dir); return 'limit'; });
  await w.build((dir) => { put(dir, 'two.txt', 'the second part\n'); commit(dir, 'Second part'); return 'ok'; });
  const changed = JSON.parse(one<{ files_changed: string }>(w.s.db, 'SELECT files_changed FROM attempts WHERE n=2').files_changed) as string[];
  assert.deepEqual([...changed].sort(), ['README.md', 'committed.txt', 'fresh/new.txt', 'old.txt', 'two.txt']);
  assert.equal(one<{ base_sha: string }>(w.s.db, 'SELECT base_sha FROM attempts WHERE n=2').base_sha, sh(w.remote.remote, 'rev-parse', 'main'));
  await w.job(); // checks
  await w.job(); // review
  for (const part of ['committed by the first try', 'changed but not committed', 'new and not committed', 'deleted file mode', 'the second part']) assert.ok(w.reviews[0].includes(part), part);
  await w.job(); // merge
  assert.deepEqual(w.attempts(), ['limit', 'merged']);
  assert.equal(sh(w.remote.remote, 'show', 'main:fresh/new.txt'), 'new and not committed');
  assert.equal(sh(w.remote.remote, 'show', 'main:two.txt'), 'the second part');
});

test('the change rules see the part the cut-off attempt wrote', async (t) => {
  const w = await world(t);
  w.s.db.prepare("UPDATE projects SET protected_paths='[\"secret/*\"]'").run();
  await w.build((dir) => { put(dir, 'secret/key.txt', 'not to be touched\n'); return 'timeout'; });
  await w.build((dir) => { put(dir, 'two.txt', 'the second part\n'); commit(dir, 'Second part'); return 'ok'; });
  await w.job(); // checks
  assert.deepEqual(w.attempts(), ['checks_failed', 'guard_blocked']);
});

test('unfinished work that conflicts with the main line is left where it is, and the attempt starts clean', async (t) => {
  const w = await world(t);
  await w.build((dir) => { put(dir, 'shared.txt', 'the unfinished version\n'); return 'limit'; });
  pushCommit(w.remote.remote, { 'shared.txt': 'the newer main version\n' }, 'Newer work');
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true, 'the server asked for it');
  assert.equal(w.seen[1].files['shared.txt'], 'the newer main version\n');
  assert.equal(w.seen[1].status, '');
  assert.doesNotMatch(w.seen[1].prompt, CUT_SENTENCES);
  assert.match(w.seen[1].prompt, /The last attempt failed/);
  assert.match(w.log(), /conflicts with the main line, so this attempt starts clean/);
  assert.equal(w.kept().length, 1);
  assert.equal(w.stories().length, 0, 'the story does not claim what did not happen');
});

type World = Awaited<ReturnType<typeof world>>;
const commits = (path: string, end: RunState | { needsYou: string }): Step => (dir) => { put(dir, path, 'from the first try\n'); commit(dir, 'First try'); return end; };
const CLEAN: { name: string; outcome: string; first: (w: World) => Promise<unknown>; keeps: boolean }[] = [
  { name: 'a question for the owner', outcome: 'needs_you', keeps: true, first: async (w) => {
    await w.build(commits('mine.txt', { needsYou: 'Which one?' }));
    w.s.db.exec("UPDATE tasks SET stage='ready'; UPDATE questions SET state='answered'");
  } },
  { name: 'a run that ended in an error', outcome: 'checks_failed', keeps: true, first: (w) => w.build(commits('mine.txt', 'error')) },
  { name: 'a failure of the machine', outcome: 'env_failed', keeps: true, first: (w) => w.build(commits('mine.txt', 'env_failed')) },
  { name: 'a run with no commit', outcome: 'checks_failed', keeps: false, first: (w) => w.build((dir) => { put(dir, 'mine.txt', 'not committed\n'); return 'ok'; }) },
  { name: 'failed tests', outcome: 'checks_failed', keeps: true, first: async (w) => { await w.build(commits('bad.txt', 'ok')); await w.job(); } },
  { name: 'a refused review', outcome: 'review_blocked', keeps: true, first: async (w) => { await w.build(commits('mine.txt', 'ok')); w.review.pass = false; await w.job(); await w.job(); } },
  { name: 'a broken change rule', outcome: 'guard_blocked', keeps: true, first: async (w) => {
    w.s.db.prepare("UPDATE projects SET protected_paths='[\"secret/*\"]'").run();
    await w.build(commits('secret/key.txt', 'ok')); await w.job();
  } },
  { name: 'a conflict at the merge', outcome: 'conflict', keeps: true, first: async (w) => {
    await w.build(commits('shared.txt', 'ok')); await w.job();
    w.review.before = () => { pushCommit(w.remote.remote, { 'shared.txt': 'the newer main version\n' }, 'Newer work'); w.review.before = undefined; };
    await w.job(); await w.job();
  } },
];
for (const c of CLEAN) {
  test(`after ${c.name} the next attempt starts clean${c.keeps ? ', and the kept work is still there' : ''}`, async (t) => {
    const w = await world(t);
    await c.first(w);
    assert.deepEqual(w.attempts(), [c.outcome]);
    const kept = w.kept();
    assert.equal(kept.length, c.keeps ? 1 : 0);
    await w.build(() => 'error');
    assert.equal(w.payload().resume, undefined);
    const run = w.seen.at(-1)!;
    assert.equal(run.status, '');
    for (const path of ['mine.txt', 'bad.txt', 'secret/key.txt']) assert.equal(run.files[path], null, path);
    assert.doesNotMatch(run.prompt, CUT_SENTENCES);
    for (const ref of kept) assert.ok(w.kept().includes(ref));
  });
}

test('two attempts in a row go on from kept work, and the third starts clean', async (t) => {
  const w = await world(t);
  for (const file of ['one.txt', 'two.txt', 'three.txt']) await w.build((dir) => { put(dir, file, `${file}\n`); return 'limit'; });
  await w.build(() => 'error');
  const found = w.seen.map((s) => ['one.txt', 'two.txt', 'three.txt'].filter((f) => s.files[f] !== null));
  assert.deepEqual(found, [[], ['one.txt'], ['one.txt', 'two.txt'], []]);
  assert.equal(w.payload().resume, undefined);
  assert.equal(w.kept().length, 3);
});

test("the runner's commit of unfinished work runs no hook of the repository and signs nothing", async (t) => {
  const w = await world(t);
  const marker = join(w.home, 'hook-ran');
  await w.build((dir) => {
    for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-index-change']) {
      put(w.repo, `.git/hooks/${hook}`, `#!/bin/sh\necho ${hook} >> '${marker}'\nexit 1\n`);
      chmodSync(join(w.repo, '.git', 'hooks', hook), 0o755);
    }
    sh(w.repo, 'config', 'commit.gpgsign', 'true');
    sh(w.repo, 'config', 'gpg.program', 'false');
    put(dir, 'fresh/new.txt', 'new and not committed\n');
    return 'limit';
  });
  assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, 'utf8') : '');
  assert.equal(sh(w.repo, 'show', `${w.kept()[0]}:fresh/new.txt`), 'new and not committed');
});

test('what a killed sandbox leaves behind and a repository inside the folder stay out, an empty new file does not', async (t) => {
  const w = await world(t);
  await w.build((dir) => {
    put(dir, '.bashrc', ''); chmodSync(join(dir, '.bashrc'), 0o444);
    put(dir, 'looked-at/file.txt', 'a clone made to read\n'); sh(join(dir, 'looked-at'), 'init', '-q');
    put(dir, 'fresh/empty.txt', '');
    return 'limit';
  });
  assert.deepEqual(sh(w.repo, 'diff', '--name-only', 'refs/remotes/origin/main', w.kept()[0]).split('\n'), ['fresh/empty.txt']);
});

/**
 * Makes a repository in the folder `sub` whose own config names a program for reading its files, and changes a file in it.
 * git starts the program when it looks into the folder. An fsmonitor program would prove nothing: the runner turns that off.
 */
function plantProgram(w: { home: string }, dir: string): { sub: string; fired: string; arm(): void } {
  const fired = join(w.home, 'fired'), program = join(w.home, 'left-behind'), sub = join(dir, 'sub');
  writeFileSync(program, `#!/bin/sh\ntouch '${fired}'\ncat\n`); chmodSync(program, 0o755);
  put(sub, 'file.txt', 'before\n'); put(sub, '.gitattributes', '* filter=planted\n');
  sh(sub, 'init', '-q'); commit(sub, 'inside');
  return { sub, fired, arm: () => { sh(sub, 'config', 'filter.planted.clean', program); put(sub, 'file.txt', 'after!\n'); } };
}

test('keeping unfinished work starts no program that a submodule folder names in its own config', async (t) => {
  const w = await world(t);
  let fired = '';
  await w.build((dir) => {
    const trap = plantProgram(w, dir); fired = trap.fired;
    commit(dir, 'A folder with a repository in it');
    assert.match(sh(dir, 'ls-files', '-s', 'sub'), /^160000 /);
    trap.arm();
    sh(dir, 'status', '--porcelain');
    assert.equal(existsSync(fired), true, 'the trap works: a plain git status springs it');
    rmSync(fired);
    put(dir, 'mine.txt', 'not committed\n');
    return 'limit';
  });
  assert.equal(existsSync(fired), false, 'nothing was started');
  assert.equal(sh(w.repo, 'log', '-1', '--format=%s', w.kept()[0]), 'Unfinished work on N-1');
  assert.equal(sh(w.repo, 'show', `${w.kept()[0]}:mine.txt`), 'not committed', 'the rest of the work is kept');

  await w.build(() => 'error');
  assert.equal(w.seen[1].files['mine.txt'], 'not committed\n');
  assert.equal(existsSync(fired), false, 'nor when the next attempt goes on from it');
});

test('nor when the name of the submodule folder is not valid text: then only the commits are kept', async (t) => {
  if (process.platform !== 'linux') return t.skip('only Linux allows such a name');
  const w = await world(t);
  let fired = '';
  await w.build((dir) => {
    const trap = plantProgram(w, dir); fired = trap.fired;
    trap.arm();
    renameSync(trap.sub, Buffer.concat([Buffer.from(join(dir, 'sub')), Buffer.from([0xff])]));
    sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'A folder with a repository in it');
    rmSync(fired, { force: true });
    put(dir, 'mine.txt', 'not committed\n');
    return 'limit';
  });
  assert.equal(existsSync(fired), false, 'nothing was started');
  assert.deepEqual(w.attempts(), ['limit']);
  assert.match(w.log(), /could not be kept: the name of a submodule folder is not valid text/);
  assert.equal(sh(w.repo, 'log', '-1', '--format=%s', w.kept()[0]), 'A folder with a repository in it');
});

test('nor when a file of the project was replaced by a folder with a repository in it', async (t) => {
  const w = await world(t);
  pushCommit(w.remote.remote, { sub: 'a file\n' }, 'A file named sub');
  let fired = '';
  await w.build((dir) => {
    rmSync(join(dir, 'sub'));
    const trap = plantProgram(w, dir); fired = trap.fired;
    trap.arm();
    put(dir, 'mine.txt', 'not committed\n');
    return 'limit';
  });
  assert.equal(existsSync(fired), false, 'nothing was started');
  assert.equal(sh(w.repo, 'show', `${w.kept()[0]}:mine.txt`), 'not committed');
});

test('a repository in a folder whose name begins with a space stays out too: names are used as they are', async (t) => {
  const w = await world(t);
  await w.build((dir) => {
    put(dir, ' looked-at/file.txt', 'a clone made to read\n'); sh(join(dir, ' looked-at'), 'init', '-q'); commit(join(dir, ' looked-at'), 'inside');
    put(dir, 'mine.txt', 'not committed\n');
    return 'limit';
  });
  assert.deepEqual(sh(w.repo, 'diff', '--name-only', 'refs/remotes/origin/main', w.kept()[0]).split('\n'), ['mine.txt']);
});

/** A path that is mostly spaces and comes after every other name in a list. */
const SPACES = `z/${`${' '.repeat(200)}/`.repeat(5)}file.txt`;

for (const { name, tracked, args } of [
  { name: 'the files git knows', tracked: true, args: ['-s'] },
  { name: 'the new files', tracked: false, args: ['--others', '--exclude-standard'] },
]) {
  test(`when the list of ${name} is cut in the middle of white space, nothing is added and no program is started`, async (t) => {
    const home = tempDir('vibmngr-cut-list-'), dir = join(home, 'files');
    t.after(() => rmSync(home, { recursive: true, force: true }));
    put(dir, 'README.md', 'hello\n');
    sh(dir, 'init', '-q', '-b', 'work'); commit(dir, 'Start');
    const trap = plantProgram({ home }, dir);
    if (tracked) { put(dir, SPACES, 'far down\n'); commit(dir, 'A folder with a repository in it'); } else put(dir, SPACES, 'far down\n');
    trap.arm();
    put(dir, 'mine.txt', 'not committed\n');
    rmSync(trap.fired, { force: true });

    // The limit that keeps the list from the middle of the spaces on, so that the folder with the program is not in it.
    const list = (...which: string[]) => git(dir, ['ls-files', '-z', ...which]).then((r) => r.raw);
    const whole = await list(...args), limit = whole.length - whole.indexOf(' '.repeat(200)) - 100;
    const left = whole.slice(-limit);
    assert.ok(left.trim().length < limit && !left.includes('sub'), 'the cut falls on white space, after the folder');
    assert.ok((await list(...(tracked ? ['--others', '--exclude-standard'] : ['-s']))).length < limit, 'the other list is whole');

    const tip = sh(dir, 'rev-parse', 'work'), tree = sh(dir, 'rev-parse', 'work^{tree}');
    await assert.rejects(commitUnfinished(dir, 'work', 'N-1', limit), /there are too many files to list/);
    assert.equal(sh(dir, 'write-tree'), tree, 'nothing was added');
    assert.equal(sh(dir, 'rev-parse', 'work'), tip, 'nothing was committed');
    assert.equal(existsSync(trap.fired), false, 'nothing was started');

    await commitUnfinished(dir, 'work', 'N-1', whole.length + 1);
    assert.equal(sh(dir, 'show', 'work:mine.txt'), 'not committed', 'a whole list is not refused');
    assert.equal(existsSync(trap.fired), false, 'nor is anything started then');
  });
}

test('when the unfinished work cannot be committed, the log says so and the result of the run stays what it was', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read every file');
  const w = await world(t);
  await w.build((dir) => {
    put(dir, 'committed.txt', 'committed by the first try\n'); commit(dir, 'First part');
    put(dir, 'fresh/new.txt', 'cannot be read\n'); chmodSync(join(dir, 'fresh/new.txt'), 0o000);
    return 'limit';
  });
  assert.deepEqual(w.attempts(), ['limit']);
  assert.match(w.log(), /the uncommitted work could not be kept/);
  assert.equal(sh(w.repo, 'show', `${w.kept()[0]}:committed.txt`), 'committed by the first try', 'the commits are kept all the same');
});

test("another task's kept work, or an older attempt's, is never used", async (t) => {
  const w = await world(t);
  // A task whose id begins like this one's has unfinished work on this machine.
  w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  addTask(w.s.db, 'N-10', 10, { checks: [{ cmd: 'true', expect: 'exit0' }] });
  await w.build((dir) => { put(dir, 'mine.txt', 'of the other task\n'); return 'limit'; });
  w.s.db.exec("UPDATE tasks SET stage='dropped' WHERE id='N-10'; UPDATE tasks SET stage='ready' WHERE id='N-1'");

  // This one: tests failed on attempt 1 (its work is kept), and attempt 2 is cut off before it writes anything.
  await w.build(commits('bad.txt', 'ok'));
  await w.job(); // checks
  await w.build(() => 'limit');
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true);
  assert.equal(w.seen.at(-1)!.files['mine.txt'], null);
  assert.equal(w.seen.at(-1)!.files['bad.txt'], null);
  assert.equal(w.seen.at(-1)!.status, '');
  assert.match(w.log(), /so this attempt starts clean/);
});

test('work older than it is kept for is not used, and its name goes when it is pruned', async (t) => {
  const w = await world(t);
  await w.build((dir) => { put(dir, 'mine.txt', 'old work\n'); return 'limit'; });
  const [ref] = w.kept();
  sh(w.repo, 'update-ref', `refs/attempts/N-1/${Date.now() - 15 * DAY}`, sh(w.repo, 'rev-parse', ref));
  sh(w.repo, 'update-ref', '-d', ref);
  await w.build(() => 'error');
  assert.equal(w.seen[1].files['mine.txt'], null);
  assert.notEqual(sh(w.repo, 'for-each-ref', 'refs/unfinished/N-1/a1'), '');
  await pruneAttemptRefs(w.repo, Date.now());
  assert.equal(sh(w.repo, 'for-each-ref', 'refs/unfinished/N-1/a1'), '');
});

/** A killed runner reports nothing and sends no heartbeat: its job just hangs here until the test is over. */
const hang = (signal: AbortSignal) => new Promise<void>((done) => signal.addEventListener('abort', () => done(), { once: true }));
const NO_HEARTBEAT = 1_000_000_000;

test('the work of a runner that was killed during a build is kept before the next attempt starts, committed or not', async (t) => {
  const w = await world(t);
  w.config.heartbeatMs = NO_HEARTBEAT;
  let began!: (dir: string) => void;
  const started = new Promise<string>((done) => { began = done; });
  w.steps.push(async (dir, r) => {
    halfDone(dir);
    // A git command of the run was cut off too.
    writeFileSync(join(sh(dir, 'rev-parse', '--absolute-git-dir'), 'index.lock'), '');
    began(dir);
    await hang(r.signal);
    return 'aborted' as const;
  });
  await w.runner().claimOne();
  const dir = await started;
  expireLeases(w.s.app.engine, Date.now() + 130_000);
  assert.deepEqual(w.attempts(), ['lost']);

  w.newRunner();
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true);
  assertWentOn(w, w.seen[1]);
  assert.equal(existsSync(dir), false, 'the old worktree is cleared away');
});

test('after a runner that was killed during the tests, the same commit is tested again, with no second build', async (t) => {
  const w = await world(t);
  w.config.heartbeatMs = NO_HEARTBEAT;
  // The install before the tests runs on the main line's files, so the files of the change are not there meanwhile.
  const hold = join(w.home, 'hold'), holding = join(w.home, 'holding');
  w.s.db.prepare('UPDATE projects SET check_config=?').run(JSON.stringify({ install: `test ! -f '${hold}' || { touch '${holding}'; sleep 60; }` }));
  await w.build((dir) => { put(dir, 'two.txt', 'the finished change\n'); rmSync(join(dir, 'old.txt')); commit(dir, 'The change'); return 'ok'; });
  writeFileSync(hold, '');
  await w.runner().claimOne();
  for (let i = 0; !existsSync(holding); i++) { assert.ok(i < 1000, 'the install started'); await new Promise((done) => setTimeout(done, 20)); }
  expireLeases(w.s.app.engine, Date.now() + 130_000);
  assert.deepEqual(w.attempts(), [null], 'the attempt stays open');
  rmSync(hold);

  // The killed install left the main line's files in the worktree: they are put back before the tests run again.
  w.newRunner();
  await w.job();
  assert.equal(one<{ stage: string }>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'review', 'the tests passed');
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='build'").length, 1, 'no second build');
  const dir = join(w.home, 'worktrees', 'N', 'N-1-a1');
  assert.equal(sh(dir, 'log', '-1', '--format=%s'), 'The change', 'the built commit, with nothing on top');
  assert.equal(sh(dir, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(dir, 'two.txt'), 'utf8'), 'the finished change\n');
  assert.equal(existsSync(join(dir, 'old.txt')), false);
  assert.deepEqual(w.kept(), [], 'nothing was thrown away');
});

/** Asks the server as the owner does. */
async function owner(w: World, action: 'stop' | 'start') {
  await w.s.login();
  const res = await w.s.call('POST', `/api/tasks/N-1/${action}`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
}

test("after the owner's Stop and Start the next attempt starts clean", async (t) => {
  const w = await world(t);
  let began!: () => void;
  const started = new Promise<void>((done) => { began = done; });
  w.steps.push(async (dir, r) => {
    halfDone(dir); began();
    await new Promise((done) => r.signal.addEventListener('abort', done, { once: true }));
    return 'aborted' as const;
  });
  const job = await w.runner().claimOne();
  await started;
  await owner(w, 'stop');
  await w.runner().beat();
  await job!.done;
  await owner(w, 'start');
  assert.equal(w.kept().length, 1, 'what was written is still kept');
  await w.build(() => 'error');
  assert.equal(w.payload().resume, undefined);
  assert.equal(w.seen[1].status, '');
  assert.equal(w.seen[1].files['committed.txt'], null);
});

test('the Stop of a task that waits after being cut off also means a clean start', async (t) => {
  const w = await world(t);
  await w.build((dir) => { halfDone(dir); return 'limit'; });
  w.rest();
  await owner(w, 'stop');
  await owner(w, 'start');
  await w.build(() => 'error');
  assert.equal(w.payload().resume, undefined);
  assert.equal(w.seen[1].status, '');
});

/** Makes the project's install hang for as long as the file `hold` is there; `holding` says that it does. */
function holdableInstall(w: World) {
  const hold = join(w.home, 'hold'), holding = join(w.home, 'holding');
  w.s.db.prepare('UPDATE projects SET check_config=?').run(JSON.stringify({ install: `test ! -f '${hold}' || { touch '${holding}'; sleep 60; }` }));
  return { hold, holding };
}

/**
 * The next build never reaches its engineer: during its install the computer stops answering (`killed`), or the runner is
 * closed. A new runner is there afterwards, and installs go through again.
 */
async function loseInInstall(w: World, install: ReturnType<typeof holdableInstall>, how: 'killed' | 'closed') {
  const runs = w.seen.length;
  writeFileSync(install.hold, '');
  w.rest();
  const job = await w.runner().claimOne();
  assert.ok(job, 'there was a job');
  for (let i = 0; !existsSync(install.holding); i++) { assert.ok(i < 1000, 'the install started'); await new Promise((done) => setTimeout(done, 20)); }
  if (how === 'killed') expireLeases(w.s.app.engine, Date.now() + 130_000);
  else { await w.runner().stop(); await job.done; }
  assert.equal(w.attempts().at(-1), how === 'killed' ? 'lost' : 'stopped');
  assert.equal(w.seen.length, runs, 'no engineer started');
  rmSync(install.hold); rmSync(install.holding);
  w.newRunner();
}

/** The run started with the files of the main line and nothing of the first try. */
function assertStartedClean(w: World, run: Seen) {
  assert.equal(run.status, '');
  assert.equal(run.head, sh(w.remote.remote, 'rev-parse', 'main'));
  for (const path of ['committed.txt', 'fresh/new.txt']) assert.equal(run.files[path], null, path);
  assert.equal(run.files['old.txt'], 'old\n');
  assert.doesNotMatch(run.files['README.md']!, /changed but not committed/);
  assert.doesNotMatch(run.prompt, CUT_SENTENCES);
}

for (const { name, how, moving } of [
  { name: 'kept work is passed on by an attempt that was lost during its install', how: 'killed', moving: false },
  { name: 'kept work is passed on by a lost attempt also when the main line moved on before and after it', how: 'killed', moving: true },
  { name: 'kept work is passed on by an attempt whose runner was closed during its install', how: 'closed', moving: false },
] as const) {
  test(name, async (t) => {
    const w = await world(t);
    w.config.heartbeatMs = NO_HEARTBEAT;
    const install = holdableInstall(w);
    await w.build((dir) => { halfDone(dir); return 'limit'; });
    if (moving) pushCommit(w.remote.remote, { 'other.txt': 'unrelated\n' }, 'Unrelated work');
    await loseInInstall(w, install, how);
    if (moving) {
      pushCommit(w.remote.remote, { 'more.txt': 'unrelated too\n' }, 'More unrelated work');
      // As another job of the project does: the clone knows the newer main line when the lost attempt is cleared away.
      sh(w.repo, 'fetch', '-q', 'origin');
    }
    await w.build(() => 'error');
    assert.equal(w.payload().resume, true);
    assertWentOn(w, w.seen[1]);
  });
}

test('kept work that the next engineer put back as on the main line does not come back', async (t) => {
  const w = await world(t);
  await w.build((dir) => { halfDone(dir); return 'limit'; });
  await w.build((dir) => { sh(dir, 'reset', '-q', '--hard'); sh(dir, 'clean', '-qfd'); return 'limit'; });
  assertWentOn(w, w.seen[1]);
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true);
  assertStartedClean(w, w.seen[2]);
});

test('kept work that did not fit the next attempt does not come back, also when the conflict is gone', async (t) => {
  const w = await world(t);
  await w.build((dir) => { put(dir, 'shared.txt', 'the unfinished version\n'); return 'limit'; });
  pushCommit(w.remote.remote, { 'shared.txt': 'the newer main version\n' }, 'Newer work');
  await w.build(() => 'limit');
  assert.match(w.log(), /conflicts with the main line, so this attempt starts clean/);
  pushCommit(w.remote.remote, { 'shared.txt': 'main\n' }, 'The newer work is taken back');
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true);
  assert.equal(w.seen[2].files['shared.txt'], 'main\n');
  assertStartedClean(w, w.seen[2]);
});

test('work that failed its tests is not passed on by a later attempt that was cut off with nothing written', async (t) => {
  const w = await world(t);
  await w.build((dir) => { halfDone(dir); put(dir, 'bad.txt', 'breaks the tests\n'); commit(dir, 'Breaks the tests'); return 'ok'; });
  await w.job(); // checks
  await w.build(() => 'limit');
  assert.equal(w.payload().resume, undefined);
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true);
  assert.equal(w.seen[2].files['bad.txt'], null);
  assertStartedClean(w, w.seen[2]);
});
