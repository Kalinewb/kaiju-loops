// A failure of the computer during the tests or the merge throws nothing away: the built commit is kept and only that step
// runs again, as a review does. The server is real (over HTTP), the runner and git are real, the provider is the fake one.
// The checks and the main line's push are broken on demand by files in a control folder. Time passes on the server's clock.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { stepRunsFailed } from '../server/engine/hold.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { testQueue } from '../server/engine/queue.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import { parseResult } from '../shared/runner-api.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';
import { addTask, all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const USAGE = { tokensIn: 1, tokensOut: 1, costEstimated: false };
const bodyFor = (file: string) => `Make ${file}.\nFAKE-SCRIPT: ${JSON.stringify({ build: { files: [{ path: file, content: `${file}\n` }, { path: '.gitignore', content: 'deps/\n' }], commit: `Add ${file}` } })}`;
type Step = 'tests' | 'review' | 'merge';
const SHUTDOWN = 'The tests were cut off, as happens when the computer shuts down.';
const PUSH_REFUSED = 'The place where the code is kept did not accept the finished change, although nobody else had changed the main line. Its rules, or what this computer is allowed to do there, have to be changed first.';
const PLAIN: Record<Step, string> = { tests: 'the tests, so only the tests run', review: 'the review, so only the review runs', merge: 'the merge, so only the merge runs' };

/**
 * The project's one check. `break` holds how many more runs are cut off by the system (exit 143), after leaving files
 * behind; `red` fails the test; `slow` waits to be stopped. A passing run notes whether the ignored file is still there.
 */
const checkScript = (ctl: string) => `
n=$(cat '${ctl}/break' 2>/dev/null || echo 0)
if [ "$n" -gt 0 ]; then
  echo $((n - 1)) > '${ctl}/break'
  mkdir -p deps && echo package > deps/pkg
  echo junk > left.txt
  echo junk >> built.txt
  exit 143
fi
if [ -e '${ctl}/slow' ]; then touch '${ctl}/started'; sleep 60; fi
if [ -e '${ctl}/red' ]; then exit 1; fi
test ! -e left.txt || exit 1
if [ -e deps/pkg ]; then echo kept >> '${ctl}/ignored'; fi
`;

/** Refuses the push while `push` is there; while `push-slow` is there it holds the push first, so a runner can be stopped during it. */
const pushHook = (ctl: string) => `#!/bin/sh
if [ -e '${ctl}/push-slow' ]; then touch '${ctl}/pushing'; while [ -e '${ctl}/push-slow' ]; do sleep 0.05; done; fi
if [ -e '${ctl}/push' ]; then echo 'the disk is full' >&2; exit 1; fi
exit 0
`;

async function until(there: () => boolean) {
  for (let i = 0; i < 1500 && !there(); i++) await new Promise((done) => setTimeout(done, 20));
  assert.ok(there(), 'it did not happen in time');
}

async function world(t: TestContext) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const ctl = tempDir('vibmngr-ctl-');
  writeFileSync(join(ctl, 'check.sh'), checkScript(ctl));
  writeFileSync(join(remote.remote, 'hooks', 'pre-receive'), pushHook(ctl));
  chmodSync(join(remote.remote, 'hooks', 'pre-receive'), 0o755);
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  let ahead = 0;
  const now = () => Date.now() + ahead;
  s.app.engine.now = now;
  /** What the next review runs do; a run with nothing left here passes. */
  const script: ('error' | 'slow' | 'refuse')[] = [];
  const reviewed: string[] = [];
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(run): Promise<RoleResult> {
      if ((run.output?.schema as { title?: string } | undefined)?.title !== 'review') return fakeAdapter.run(run);
      reviewed.push(sh(run.cwd, 'rev-parse', 'HEAD'));
      const next = script.shift();
      if (next === 'error') return { state: 'error', text: 'the reviewer broke off', usage: USAGE, limitsSeen: [], durationMs: 0 };
      if (next === 'slow') {
        writeFileSync(join(ctl, 'reviewing'), '');
        await new Promise<void>((done) => run.signal.addEventListener('abort', () => done(), { once: true }));
        return { state: 'aborted', text: '', usage: USAGE, limitsSeen: [], durationMs: 0 };
      }
      return fakeAdapter.run(run);
    },
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', adapters: registryOf([adapter]),
    // The sandbox has its own tests, and not every machine can start one.
    sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  const checks = [{ cmd: `sh '${join(ctl, 'check.sh')}'`, expect: 'exit0' }];
  seedProject(s.db, machineId, { repoUrl: remote.remote, body: bodyFor('built.txt'), files: ['built.txt'], engineersMax: 1, checks });
  await s.login();
  let runner = new Runner(config);
  const runners = [runner];
  t.after(async () => {
    rmSync(join(ctl, 'push-slow'), { force: true });
    for (const r of runners) await r.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); rmSync(ctl, { recursive: true, force: true }); s.close();
  });

  const dir = join(home, 'worktrees', 'N', 'N-1-a1');
  const clone = join(home, 'repos', 'N');
  const w = {
    s, remote, script, reviewed, machineId, dir, clone, now, checks,
    pass: (ms: number) => { ahead += ms; },
    run: () => runner.runOnce(),
    beat: () => runner.beat(),
    set: (name: string, value = '') => writeFileSync(join(ctl, name), value),
    unset: (name: string) => rmSync(join(ctl, name), { force: true }),
    has: (name: string) => existsSync(join(ctl, name)),
    read: (name: string) => readFileSync(join(ctl, name), 'utf8'),
    /** Runs the next job and stops the runner while it works, once `busy` says it is at it; then starts a new runner. */
    async closeDuring(busy: string, release?: () => void) {
      const running = runner.runOnce();
      await until(() => w.has(busy));
      const stopping = runner.stop();
      release?.();
      await stopping;
      await running;
      w.unset(busy);
      runner = new Runner(config); runners.push(runner);
    },
    async build() {
      assert.equal(await runner.runOnce(), true, 'the build');
      return one<{ head_sha: string }>(s.db, "SELECT head_sha FROM attempts WHERE task_id='N-1'").head_sha;
    },
    task: () => one<{ stage: string; attempts_count: number }>(s.db, "SELECT stage, attempts_count FROM tasks WHERE id='N-1'"),
    attempts: () => all<{ id: string; outcome: string | null; counted: number; head_sha: string }>(s.db, "SELECT * FROM attempts WHERE task_id='N-1' ORDER BY n"),
    jobs: (kind: string, task = 'N-1') => all<{ state: string; attempt_id: string; payload: string; result: string | null }>(s.db, 'SELECT * FROM jobs WHERE kind=? AND task_id=? ORDER BY created_at, rowid', kind, task),
    wait: (id = 'N-1') => one<{ phase: string; cause_code: string | null; cause_tech: string | null; cause_plain: string | null }>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id),
    async card() { return (await s.call('GET', '/api/tasks/N-1')).json as { status: { tech: string; plain: string } }; },
    hasBranch: () => sh(clone, 'for-each-ref', 'refs/heads/loop/N-1-a1') !== '',
    keptRefs: () => sh(clone, 'for-each-ref', '--format=%(objectname)', 'refs/attempts/N-1').split('\n').filter(Boolean),
    /** The change is still there: nothing ended, nothing counted, the files kept, one job of the step queued. */
    assertKept(step: Step, head: string) {
      assert.equal(w.task().stage, step === 'merge' ? 'merging' : step);
      assert.equal(w.task().attempts_count, 0);
      assert.deepEqual(w.attempts().map((a) => [a.outcome, a.head_sha]), [[null, head]]);
      assert.equal(w.jobs(step === 'tests' ? 'checks' : step).filter((j) => j.state === 'queued').length, 1);
      assert.ok(existsSync(dir), 'the worktree stays');
      assert.ok(w.hasBranch(), 'the branch stays');
    },
    /** The task and its card say that the change is kept and only this step runs again, in both wordings. */
    async assertKeptWait(step: Step, cause?: string) {
      const wait = w.wait();
      assert.equal(wait.cause_code, 'waiting_retry_kept', step);
      if (cause === undefined) assert.match(wait.cause_plain!, new RegExp(`^The change is finished and kept\\. Something on the computer went wrong during ${PLAIN[step]} again at \\d\\d:\\d\\d\\.$`));
      else {
        const start = `${cause} The change is finished and kept, and only the ${step === 'tests' ? 'tests run' : `${step} runs`} again at `;
        assert.equal(wait.cause_plain!.slice(0, start.length), start);
        assert.match(wait.cause_plain!.slice(start.length), /^\d\d:\d\d\.$/);
      }
      assert.match(wait.cause_tech!, new RegExp(`retry of the ${step} only .*not before \\d\\d:\\d\\d: change kept`));
      const card = await w.card();
      assert.ok(card.status.plain.includes(`only the ${step === 'tests' ? 'tests run' : `${step} runs`} again at`), card.status.plain);
      assert.ok(card.status.tech.includes(`retry of the ${step} only`), card.status.tech);
    },
    /** The commit is on the main line, after one build and in one attempt. */
    assertMerged(head: string) {
      assert.equal(w.task().stage, 'merged');
      assert.equal(remoteMain(remote.remote), head, 'the commit that was built is the one merged');
      assert.equal(w.jobs('build').length, 1, 'one build in all');
      assert.deepEqual(w.attempts().map((a) => a.outcome), ['merged']);
    },
    /** The attempt ended; a heartbeat clears its files away and keeps its commit. */
    async assertCleared(head: string) {
      await w.beat();
      assert.equal(existsSync(dir), false);
      assert.equal(w.hasBranch(), false);
      assert.deepEqual(w.keptRefs(), [head]);
    },
  };
  return w;
}

test('tests that could not run keep the change: after the rest the same commit is tested again, reviewed and merged, with one build', async (t) => {
  const w = await world(t);
  const head = await w.build();
  w.set('break', '1');
  assert.equal(await w.run(), true, 'the tests that are cut off');
  w.assertKept('tests', head);
  await w.assertKeptWait('tests', SHUTDOWN);
  assert.ok(existsSync(join(w.dir, 'left.txt')), 'the broken run left files');
  const moved = one<{ text_tech: string; text_plain: string }>(w.s.db, "SELECT * FROM events WHERE text_code='step_retry'");
  assert.match(moved.text_tech, /tests did not finish: .*exit 143/);
  assert.match(moved.text_plain, /finished change is kept and only the tests run again\. It does not count/);

  w.pass(5 * MIN - 5_000);
  assert.equal(await w.run(), false, 'nothing runs before its time');
  await w.assertKeptWait('tests', SHUTDOWN);
  w.pass(5_000);
  assert.equal(await w.run(), true, 'the tests again');
  assert.notEqual(w.wait().cause_code, 'waiting_retry_kept', 'the wait is gone once the step has run');
  assert.deepEqual(w.jobs('checks').map((j) => (JSON.parse(j.payload) as { again?: boolean }).again), [undefined, true]);
  assert.equal(w.read('ignored'), 'kept\n', 'the files left behind were removed, the ignored one was not');
  assert.equal(await w.run(), true, 'the review');
  assert.equal(await w.run(), true, 'the merge');
  assert.deepEqual(w.reviewed, [head]);
  w.assertMerged(head);
});

test('a merge that ends in an error is merged again, and the owner is not asked for an OK a second time', async (t) => {
  const w = await world(t);
  w.s.db.prepare("UPDATE projects SET approvals='[\"every_change\"]'").run();
  const head = await w.build();
  await w.run(); await w.run(); // the tests and the review
  const question = one<{ id: string }>(w.s.db, 'SELECT id FROM questions');
  const answered = await w.s.call('POST', `/api/questions/${question.id}/answer`, { choice: 'Merge it' });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));

  w.set('push');
  assert.equal(await w.run(), true, 'the merge that fails');
  w.assertKept('merge', head);
  await w.assertKeptWait('merge', PUSH_REFUSED);
  assert.match(one<{ text_tech: string }>(w.s.db, "SELECT * FROM events WHERE text_code='step_retry'").text_tech, /merge did not finish: .*refused/);
  w.unset('push');
  assert.equal(await w.run(), false, 'it rests first');
  w.pass(5 * MIN);
  assert.equal(await w.run(), true, 'the merge again');
  w.assertMerged(head);
  assert.equal(all(w.s.db, 'SELECT 1 FROM questions').length, 1, 'asked once');
});

test('a test run that rests holds back nobody: other tasks are tested meanwhile, and it has no place in the line', async (t) => {
  const w = await world(t);
  const head = await w.build();
  w.set('break', '1');
  await w.run();
  addTask(w.s.db, 'N-2', 2, { files: ['other.txt'], body: bodyFor('other.txt'), checks: [{ cmd: 'test -f other.txt', expect: 'exit0' }] });

  assert.equal(await w.run(), true, 'the one engineer is free: the other build');
  assert.equal(w.wait('N-2').cause_code, 'waiting_tests');
  assert.doesNotMatch(w.wait('N-2').cause_tech!, /ahead/, 'the resting run is not ahead of it');
  assert.deepEqual(testQueue(w.s.db, w.machineId, w.now()).map((e) => [e.taskId, e.position]), [['N-2', 1]]);
  await w.assertKeptWait('tests', SHUTDOWN);
  assert.equal(await w.run(), true, 'the other tests');
  assert.equal(w.jobs('checks', 'N-2')[0]!.state, 'done');
  assert.equal(w.jobs('checks').at(-1)!.state, 'queued');
  w.assertKept('tests', head);

  // The rest is over and no test place is free: the task waits its turn and names no time that has passed.
  w.pass(5 * MIN);
  claimWork(w.s.app.engine, w.machineId, { free_engineer_slots: 0, free_test_slots: 0 });
  assert.equal(w.wait().phase, 'waiting_tests');
  assert.equal(w.wait().cause_code, 'waiting_tests');
});

test('failures of the tests, the review and the merge add up: the change is kept up to the cap, and one more ends the attempt, uncounted', async (t) => {
  const w = await world(t);
  assert.equal(ENV_FAILED_CAP, 3);
  const head = await w.build();
  w.set('break', '1');
  w.script.push('error');
  await w.run(); // the first: the tests
  w.assertKept('tests', head);
  w.pass(5 * MIN);
  await w.run(); // the tests pass
  await w.run(); // the second: the review
  w.assertKept('review', head);
  await w.assertKeptWait('review');
  w.pass(5 * MIN);
  await w.run(); // the review passes
  w.set('push');
  await w.run(); // the third: the merge
  w.assertKept('merge', head);
  assert.equal(stepRunsFailed(w.s.db, w.attempts()[0]!.id), 3);

  w.pass(5 * MIN);
  await w.run(); // the fourth
  assert.deepEqual(w.attempts().map((a) => [a.outcome, a.counted]), [['env_failed', 0]]);
  assert.equal(w.task().stage, 'ready');
  assert.equal(w.task().attempts_count, 0);
  assert.equal(w.jobs('merge').filter((j) => j.state === 'queued').length, 0);
  await w.assertCleared(head);
});

test('a failing test discards the change as before', async (t) => {
  const w = await world(t);
  const head = await w.build();
  w.set('red');
  await w.run();
  assert.deepEqual(w.attempts().map((a) => [a.outcome, a.counted]), [['checks_failed', 1]]);
  assert.equal(w.task().stage, 'ready');
  assert.equal(w.task().attempts_count, 1);
  assert.equal(existsSync(w.dir), false);
  assert.equal(w.hasBranch(), false);
  assert.deepEqual(w.keptRefs(), [head]);
});

test('a broken change rule discards the change as before', async (t) => {
  const w = await world(t);
  w.s.db.prepare("UPDATE projects SET owner_only_paths='[\"built.txt\"]'").run();
  const head = await w.build();
  await w.run();
  assert.deepEqual(w.attempts().map((a) => [a.outcome, a.counted]), [['guard_blocked', 1]]);
  assert.equal(existsSync(w.dir), false);
  assert.deepEqual(w.keptRefs(), [head]);
});

test('a conflict discards the change as before', async (t) => {
  const w = await world(t);
  const head = await w.build();
  await w.run(); await w.run();
  pushCommit(w.remote.remote, { 'built.txt': 'somebody else\n' }, 'The same file');
  await w.run();
  assert.deepEqual(w.attempts().map((a) => [a.outcome, a.counted]), [['conflict', 1]]);
  assert.equal(existsSync(w.dir), false);
  assert.equal(w.hasBranch(), false);
  assert.deepEqual(w.keptRefs(), [head]);
});

test('a lost lease in the tests, the review and the merge waits for the computer and goes on with the same commit', async (t) => {
  const w = await world(t);
  const head = await w.build();
  for (const [step, kind] of [['tests', 'checks'], ['review', 'review'], ['merge', 'merge']] as const) {
    const job = claimWork(w.s.app.engine, w.machineId, { free_engineer_slots: 1, free_test_slots: 1 });
    assert.equal(job?.payload.kind, kind); // taken and never answered
    w.pass(w.s.app.engine.leaseMs + 1000);
    assert.equal(expireLeases(w.s.app.engine).length, 1);
    w.assertKept(step, head);
    assert.equal(w.wait().phase, 'asleep', step);
    assert.equal(await w.run(), false, 'it rests before the next run');
    await w.beat();
    await w.assertKeptWait(step);
    w.pass(5 * MIN);
    assert.equal(await w.run(), true, `the ${step} again`);
    assert.notEqual(w.wait()?.cause_code, 'waiting_retry_kept');
  }
  w.assertMerged(head);
});

test('a runner that is closing uses up no try: each step is queued again at once, and a new runner goes on with the same commit', async (t) => {
  const w = await world(t);
  const head = await w.build();
  const assertStopped = (step: Step) => {
    w.assertKept(step, head);
    const kind = step === 'tests' ? 'checks' : step;
    assert.equal((JSON.parse(w.jobs(kind).at(-2)!.result!) as { stopped?: boolean }).stopped, true, step);
    assert.equal(stepRunsFailed(w.s.db, w.attempts()[0]!.id), 0, 'nothing counted');
    assert.notEqual(w.wait().cause_code, 'waiting_retry_kept', 'no rest');
    const line = all<{ text_plain: string }>(w.s.db, "SELECT text_plain FROM events WHERE text_code='step_stopped'").at(-1)!;
    assert.match(line.text_plain, /was closed during .* finished change is kept/);
  };

  // More often than the cap.
  w.set('slow');
  for (let i = 0; i <= ENV_FAILED_CAP; i++) {
    await w.closeDuring('started');
    assertStopped('tests');
  }
  w.unset('slow');
  assert.equal(await w.run(), true, 'the tests, at once');

  w.script.push('slow');
  await w.closeDuring('reviewing');
  assertStopped('review');
  assert.equal(await w.run(), true, 'the review, at once');

  w.set('push'); w.set('push-slow');
  await w.closeDuring('pushing', () => w.unset('push-slow'));
  assertStopped('merge');
  w.unset('push');
  assert.equal(await w.run(), true, 'the merge, at once');
  assert.deepEqual(w.reviewed, [head, head]);
  w.assertMerged(head);
});

for (const step of ['tests', 'merge'] as const) {
  test(`Stop while the change waits for its ${step} to run again ends the attempt and clears it away, keeping the commit`, async (t) => {
    const w = await world(t);
    const head = await w.build();
    if (step === 'tests') w.set('break', '1');
    else { await w.run(); await w.run(); w.set('push'); }
    await w.run();
    w.assertKept(step, head);
    await w.beat();
    assert.ok(existsSync(w.dir), 'a heartbeat leaves the worktree of an open attempt alone');

    const stopped = await w.s.call('POST', '/api/tasks/N-1/stop');
    assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
    assert.equal(w.task().stage, 'held');
    assert.deepEqual(w.attempts().map((a) => [a.outcome, a.counted]), [['stopped', 0]]);
    assert.equal(w.jobs(step === 'tests' ? 'checks' : step).filter((j) => j.state === 'queued' || j.state === 'leased').length, 0);
    await w.assertCleared(head);
    w.pass(60 * MIN);
    assert.equal(await w.run(), false, 'nothing starts for a stopped task');
  });
}

test('the new texts read well with and without a time, and a stopped mark is kept only on a result that decides nothing', () => {
  for (const [step, only] of [['tests', 'the tests run'], ['review', 'the review runs'], ['merge', 'the merge runs']] as const) {
    assert.equal(words('waiting_retry_kept', { step, until: timeOfDay(Date.UTC(2026, 11, 23, 14, 5)) }).plain,
      `The change is finished and kept. Something on the computer went wrong during the ${step}, so only ${only} again at 14:05.`);
    assert.equal(words('waiting_retry_kept', { step }).plain, `The change is finished and kept. Something on the computer went wrong during the ${step}, so only ${only} again.`);
  }
  const stopped = (kind: 'checks' | 'review' | 'merge', result: object) => {
    const parsed = parseResult(kind, { ...result, stopped: true });
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    return parsed.ok && (parsed.value as { stopped?: boolean }).stopped;
  };
  assert.equal(stopped('checks', { outcome: 'could_not_run' }), true);
  assert.equal(stopped('checks', { outcome: 'passed' }), undefined);
  assert.equal(stopped('review', { outcome: 'error' }), true);
  assert.equal(stopped('review', { outcome: 'limit' }), undefined);
  assert.equal(stopped('merge', { outcome: 'error' }), true);
  assert.equal(stopped('merge', { outcome: 'conflict' }), undefined);
});
