// One attempt has one worktree, so a runner never has two jobs working on it at once: a step the server hands out again
// (after this computer slept) stops the old job and waits until it has ended and reported. The server is a stand-in
// behind the injected fetch; the git work and the check commands are real. Order is proven by files the commands wait for.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { createWorktree } from '../runner/git.ts';
import { Runner } from '../runner/index.ts';
import type { ChecksPayload, ClaimedJob, FinishRequest, ProjectInfo } from '../shared/runner-api.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

/** Waits for `ready`, and fails with `what` when it does not come in time. */
async function until(ready: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A shell loop that goes on until the file is there. */
const waitFor = (file: string) => `while [ ! -e '${file}' ]; do sleep 0.02; done`;

/** A runner with two test places, two projects' repositories, and the stand-in server. */
function world(t: TestContext) {
  const remote = makeRemote();
  const root = tempDir('vibmngr-onejob-');
  /** A file the commands and the test tell each other things with. */
  const sign = (name: string) => join(root, name);
  const give = (name: string) => writeFileSync(sign(name), '');
  const notch: ProjectInfo = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const other: ProjectInfo = { id: 'p2', key: 'M', name: 'Other', main_branch: 'main', repo_url: remote.remote };

  const server = {
    jobs: [] as ClaimedJob<ChecksPayload>[], stop: [] as string[], running: [] as string[][], logs: {} as Record<string, string>,
    finished: {} as Record<string, FinishRequest>,
    /** Jobs whose finish report the server does not answer until it is released. */
    held: {} as Record<string, Promise<void>>,
  };
  const releases: (() => void)[] = [];
  /** Holds the job's finish report. The returned function lets it through; the sign `<job>-reported` is there from then on. */
  const hold = (job: string) => {
    let release = () => {};
    server.held[job] = new Promise<void>((done) => { release = () => { give(`${job}-reported`); done(); }; });
    releases.push(release);
    return release;
  };
  const answer = async (path: string, body: string): Promise<unknown> => {
    if (path === '/api/runner/hello') return { machine_id: 'm1', heartbeat_s: 15, lease_s: 60, resume: [], discard: [] };
    if (path === '/api/runner/claim') return { job: server.jobs.shift() ?? null };
    if (path === '/api/runner/heartbeat') {
      server.running.push((JSON.parse(body) as { running: string[] }).running);
      return { commands: server.stop.map((job_id) => ({ type: 'stop', job_id })) };
    }
    if (path === '/api/runner/worktrees') return { discard: [] };
    const sent = /^\/api\/runner\/jobs\/([^/]+)\/(finish|log)$/.exec(path);
    if (sent?.[2] === 'log') server.logs[sent[1]!] = (server.logs[sent[1]!] ?? '') + body;
    if (sent?.[2] === 'finish') {
      await server.held[sent[1]!];
      server.finished[sent[1]!] = JSON.parse(body) as FinishRequest;
    }
    return { ok: true, stored: 0, size: 0, ignored: false };
  };

  const runner = new Runner({
    server: 'http://server.test', home: join(root, 'runner'), tokenFile: join(root, 'token'), adapter: 'fake', engineerSlots: 0, testSlots: 2,
    pollMs: 10, heartbeatMs: 3_600_000, name: 'test', adapters: registryOf([fakeAdapter]), sandbox: { platform: 'darwin' },
    fetch: async (url, init) => Response.json(await answer(new URL(String(url)).pathname, String(init?.body ?? ''))),
  });
  t.after(async () => {
    for (const release of releases) release();
    give('clear-go');
    await runner.stop();
    remote.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** An attempt with one commit on its branch, as a build leaves it. */
  const built = async (project: ProjectInfo, taskId: string) => {
    const wt = await createWorktree(runner['home'], project, taskId, 1);
    writeFileSync(join(wt.dir, 'thing.txt'), `${project.key} ${taskId}\n`);
    sh(wt.dir, 'add', 'thing.txt');
    sh(wt.dir, 'commit', '-q', '-m', 'Add a thing');
    return { project, taskId, dir: wt.dir, head: sh(wt.dir, 'rev-parse', 'HEAD') };
  };

  /** Claims a checks job that runs `cmd` on the built commit. `again` as the server sets it for a step it hands out again. */
  const claim = async (id: string, change: Awaited<ReturnType<typeof built>>, cmd: string, again = false) => {
    server.jobs.push({
      id, lease_until: Date.now() + 60_000,
      payload: {
        kind: 'checks', project: change.project, attempt: { id: `a-${change.taskId}`, n: 1, branch: `loop/${change.taskId}-a1` },
        task: { id: change.taskId, title: 'Add a thing', body: 'Add it.', hint: null, checks: [{ cmd, expect: 'exit0' }], files: [], allow_test_edits: false },
        base_sha: remote.seed, head_sha: change.head, timeout_s: 30, ownerOnlyGlobs: [], protectedGlobs: [], testGlobs: [], appendOnlyGlobs: [],
        allowPaths: [], ownerAllowPaths: [], ...(again ? { again: true as const } : {}),
      },
    });
    const active = await runner.claimOne();
    assert.ok(active, 'the job was claimed');
    return active;
  };
  const waiting = (job: string) => until(() => (server.logs[job] ?? '').includes('earlier run of the same change'), `${job} did not say that it waits`);
  const outcome = (job: string) => (server.finished[job] as { result?: { outcome?: string; stopped?: boolean } } | undefined)?.result;
  return { runner, server, notch, other, sign, give, hold, built, claim, waiting, outcome };
}

/** A check that changes the files it is judging, says that it runs, and never ends by itself. */
const slow = (w: ReturnType<typeof world>, name: string) => `echo changed >> README.md; echo x > scratch.txt; touch '${w.sign(name)}'; ${waitFor(w.sign('never'))}`;

test('a second job for an attempt stops the first and starts only when that one has ended and reported', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await w.runner.connect();
  const change = await w.built(w.notch, 'N-1');
  const release = w.hold('job-old');
  const old = await w.claim('job-old', change, slow(w, 'old-started'));
  await until(() => existsSync(w.sign('old-started')), 'the first check did not start');

  // It passes only on the built commit as it was committed, and only after the old job's report is through.
  const cmd = `touch '${w.sign('new-ran')}' && test -e '${w.sign('job-old-reported')}' && test "$(git rev-parse HEAD)" = ${change.head} && git diff --quiet HEAD && test ! -e scratch.txt`;
  const next = await w.claim('job-new', change, cmd, true);
  assert.equal(old.abort.signal.aborted, true, 'the first job was stopped');
  await w.waiting('job-new');

  // A heartbeat during the wait names both.
  await w.runner.beat();
  assert.deepEqual(w.server.running.at(-1), ['job-old', 'job-new']);
  assert.equal(existsSync(w.sign('new-ran')), false, 'the second check has not run');
  assert.equal(next.abort.signal.aborted, false);

  release();
  await next.done;
  assert.equal(w.outcome('job-old')?.outcome, 'could_not_run');
  assert.equal(w.outcome('job-new')?.outcome, 'passed');
  assert.equal(w.server.logs['job-new']!.match(/earlier run of the same change/g)!.length, 1);
});

test('an old job that ends late as failed and clears the attempt away does not harm the new one', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await w.runner.connect();
  const change = await w.built(w.notch, 'N-1');
  // Holds the old job in the middle of clearing away: its commit is kept, its folder and branch are still to be removed.
  writeFileSync(join(w.runner['home'].repoDir(w.notch), '.git', 'hooks', 'reference-transaction'),
    `#!/bin/sh\n[ "$1" = committed ] || exit 0\ngrep -q ' refs/attempts/' || exit 0\ntouch '${w.sign('clearing')}'\n${waitFor(w.sign('clear-go'))}\n`, { mode: 0o755 });
  const release = w.hold('job-old');
  const old = await w.claim('job-old', change, 'exit 1');
  await until(() => existsSync(w.sign('clearing')), 'the first job did not start to clear away');

  const cmd = `test -e '${w.sign('job-old-reported')}' && test "$(git rev-parse HEAD)" = ${change.head} && git diff --quiet HEAD && touch '${w.sign('new-started')}' && ${waitFor(w.sign('new-go'))} && test -e thing.txt`;
  const next = await w.claim('job-new', change, cmd, true);
  await w.waiting('job-new');
  w.give('clear-go');
  release();
  await old.done;
  assert.equal(w.outcome('job-old')?.outcome, 'failed');
  assert.notEqual(sh(w.runner['home'].repoDir(w.notch), 'for-each-ref', 'refs/attempts'), '', 'the first job did clear the attempt away');

  await until(() => existsSync(w.sign('new-started')), 'the second check did not start on the built commit');
  assert.equal(readFileSync(join(change.dir, 'thing.txt'), 'utf8'), 'N N-1\n', 'the worktree is there while the new job runs');
  w.give('new-go');
  await next.done;
  assert.equal(w.outcome('job-new')?.outcome, 'passed');
});

test('a job stopped by a heartbeat while it waits ends and is reported', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await w.runner.connect();
  const change = await w.built(w.notch, 'N-1');
  const release = w.hold('job-old');
  await w.claim('job-old', change, slow(w, 'old-started'));
  await until(() => existsSync(w.sign('old-started')), 'the first check did not start');
  // Never ends by itself: it is over only because the stop reaches it.
  const next = await w.claim('job-new', change, `touch '${w.sign('new-ran')}'; ${waitFor(w.sign('never'))}`, true);
  await w.waiting('job-new');

  w.server.stop = ['job-new'];
  await w.runner.beat();
  assert.equal(next.abort.signal.aborted, true);
  assert.equal(existsSync(w.sign('new-ran')), false, 'the stopped job does not start while the first is still there');
  release();
  await next.done;
  assert.equal(w.outcome('job-new')?.outcome, 'could_not_run');
});

test('a runner that closes while a job waits reports it as stopped', { timeout: 30_000 }, async (t) => {
  const w = world(t);
  await w.runner.connect();
  const change = await w.built(w.notch, 'N-1');
  const release = w.hold('job-old');
  await w.claim('job-old', change, slow(w, 'old-started'));
  await until(() => existsSync(w.sign('old-started')), 'the first check did not start');
  await w.claim('job-new', change, waitFor(w.sign('never')), true);
  await w.waiting('job-new');

  const closed = w.runner.stop();
  release();
  await closed;
  assert.equal(w.outcome('job-new')?.outcome, 'could_not_run');
  assert.equal(w.outcome('job-new')?.stopped, true, 'a closing runner uses up no try');
});

test('jobs of different attempts, also of two projects with the same task, run side by side', { timeout: 30_000 }, async (t) => {
  for (const [project, taskId] of [['notch', 'N-2'], ['other', 'N-1']] as const) {
    await t.test(`${project} ${taskId} beside notch N-1`, async (s) => {
      const w = world(s);
      await w.runner.connect();
      const first = await w.built(w.notch, 'N-1');
      const second = await w.built(w[project], taskId);
      const both = (name: string) => `touch '${w.sign(name)}'; ${waitFor(w.sign('go'))}`;
      const a = await w.claim('job-a', first, both('a-started'));
      const b = await w.claim('job-b', second, both('b-started'));
      await until(() => existsSync(w.sign('a-started')) && existsSync(w.sign('b-started')), 'the two checks did not run at once');
      assert.equal(a.abort.signal.aborted, false);
      w.give('go');
      await Promise.all([a.done, b.done]);
      assert.equal(w.outcome('job-a')?.outcome, 'passed');
      assert.equal(w.outcome('job-b')?.outcome, 'passed');
      assert.equal(w.server.logs['job-b']?.includes('earlier run'), false);
    });
  }
});
