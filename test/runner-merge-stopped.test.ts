// A stopped job (a closing runner, or a lease the server took back) ends the tests before a merge and pushes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree, ensureClone } from '../runner/git.ts';
import { runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { serial } from '../runner/process.ts';
import type { CheckSpec, InstallSpec, MergePayload, MergeResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';
import { unsandboxed } from './helpers/checks.ts';

const STOPPED = 'The merge was stopped, so nothing was pushed.';
const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

function world() {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const payload = (head: string, checks: CheckSpec[] = [], task = 'N-1'): MergePayload => ({
    kind: 'merge', head_sha: head, project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: task, title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: `loop/${task}-a1` },
  });
  const attempt = async (files: Record<string, string>, task = 'N-1') => {
    const wt = await createWorktree(home, project, task, 1);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(wt.dir, path)), { recursive: true });
      writeFileSync(join(wt.dir, path), text);
    }
    sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', `the attempt of ${task}`);
    return { wt, head: sh(wt.dir, 'rev-parse', 'HEAD') };
  };
  /** Starts a merge with a stop signal of its own. `onLog` sees each piece of the job log and may stop the merge there. */
  const start = (p: MergePayload, onLog: (text: string, stop: () => void) => void = () => {}) => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    const said = { log: '' };
    const done = mergeAttempt(home, p, (t) => { said.log += t; onLog(t, stop); }, unsandboxed, undefined, undefined, controller.signal);
    return { done, stop, said };
  };
  return { remote, home, project, root, payload, attempt, start, close() { remote.close(); rmSync(root, { recursive: true, force: true }); } };
}

/** An attempt, and newer work on the main line in the same folder, so that the merge runs the task's tests again. */
async function nearbyWork(w: ReturnType<typeof world>) {
  const { wt, head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
  const theirs = pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  return { wt, head, theirs };
}

async function until(what: string, ok: () => boolean, ms = 20000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`${what}: still not true after ${ms} ms`);
    await sleep(20);
  }
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n');

/** Holds every push to the remote open until `release` is written (about 20 s at most, so a broken test cannot hang). */
function heldPush(w: ReturnType<typeof world>) {
  const started = join(w.root, 'push-started'), release = join(w.root, 'push-release');
  writeFileSync(join(w.remote.remote, 'hooks', 'pre-receive'),
    `#!/bin/sh\n: > '${started}'\ni=0\nwhile [ ! -e '${release}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done\nexit 0\n`, { mode: 0o755 });
  return { started, release: () => writeFileSync(release, '') };
}

test('a stop during the tests ends the command and the merge, starts no second run and pushes nothing; the same commit merges later', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head, theirs } = await nearbyWork(w);
  const slow = join(w.root, 'slow'), pid = join(w.root, 'pid'), runs = join(w.root, 'runs');
  writeFileSync(slow, '');
  const check = exit0(`echo run >> '${runs}'; test -f '${slow}' || exit 0; sleep 30 & echo $! > '${pid}'; wait`);
  const merge = w.start(w.payload(head, [check]));
  await until('the test command never started', () => existsSync(pid) && readFileSync(pid, 'utf8').endsWith('\n'));
  const stoppedAt = Date.now();
  merge.stop();
  const result = await merge.done;
  assert.ok(Date.now() - stoppedAt < 10_000, `the merge took ${Date.now() - stoppedAt} ms to end`);
  assert.equal(result.outcome, 'error', merge.said.log);
  assert.match(result.detail!, /^The checks could not run again after main moved, so nothing was pushed: /);
  await until('the test command is still running', () => !alive(Number(readFileSync(pid, 'utf8'))), 5000);
  assert.equal(lines(runs).length, 1, 'no second run');
  assert.equal(remoteMain(w.remote.remote), theirs);
  assert.ok(existsSync(wt.dir), 'the worktree is kept');

  rmSync(slow);
  const again = await w.start(w.payload(head, [check])).done;
  assert.equal(again.outcome, 'merged');
  assert.equal(remoteMain(w.remote.remote), again.sha);
  assert.equal(sh(w.remote.remote, 'show', 'main:src/mine.txt'), 'mine');
});

test('a stop between a failed run and the next starts no new run, and the answer is no conflict', async (t) => {
  const w = world(); t.after(w.close);
  const { wt, head, theirs } = await nearbyWork(w);
  const runs = join(w.root, 'runs');
  const merge = w.start(w.payload(head, [exit0(`echo run >> '${runs}'; exit 1`)]), (text, stop) => { if (text.startsWith('failed; run again')) stop(); });
  assert.deepEqual(await merge.done, { outcome: 'error', detail: STOPPED });
  assert.equal(lines(runs).length, 1);
  assert.ok(merge.said.log.includes(STOPPED), merge.said.log);
  assert.equal(remoteMain(w.remote.remote), theirs);
  assert.ok(existsSync(wt.dir), 'the worktree is kept');
});

test('a stop before the push, without tests or before they start, pushes nothing', async (t) => {
  for (const checks of [[], [exit0('false')]]) {
    const w = world(); t.after(w.close);
    const { head, theirs } = await nearbyWork(w);
    const merge = w.start(w.payload(head, checks), (text, stop) => { if (text.startsWith('main moved')) stop(); });
    assert.deepEqual(await merge.done, { outcome: 'error', detail: STOPPED });
    assert.ok(merge.said.log.includes(STOPPED), merge.said.log);
    assert.doesNotMatch(merge.said.log, /^\$ /m, 'no test command was started');
    assert.equal(remoteMain(w.remote.remote), theirs);
  }
});

test('a stop after the tests passed pushes nothing', async (t) => {
  const w = world(); t.after(w.close);
  const { head, theirs } = await nearbyWork(w);
  const once = join(w.root, 'failed-once');
  const check = exit0(`test -f '${once}' && exit 0; touch '${once}'; exit 1`);
  const merge = w.start(w.payload(head, [check]), (text, stop) => { if (text.includes('passed when it was run again')) stop(); });
  assert.deepEqual(await merge.done, { outcome: 'error', detail: STOPPED });
  assert.match(merge.said.log, /passed when it was run again/);
  assert.equal(remoteMain(w.remote.remote), theirs);
});

test('a stop while the push waits for the repository\'s turn pushes nothing', async (t) => {
  const w = world(); t.after(w.close);
  const { head, theirs } = await nearbyWork(w);
  const repo = await ensureClone(w.home, w.project);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  t.after(() => release());
  let taken = false;
  const merge = w.start(w.payload(head), (text) => {
    if (text.startsWith('main moved')) { taken = true; void serial(repo, () => held); }
  });
  await until('the main line never moved for the merge', () => taken);
  // Long enough for the rebase to end and the push to queue behind the turn that is held.
  await sleep(1000);
  merge.stop();
  release();
  assert.deepEqual(await merge.done, { outcome: 'error', detail: STOPPED });
  assert.equal(remoteMain(w.remote.remote), theirs);
});

test('a stop while a merge waits behind another merge of the repository pushes nothing, and the other ends as normal', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await nearbyWork(w);
  const second = await w.attempt({ 'src/second.txt': 'second\n' }, 'N-2');
  const started = join(w.root, 'started'), go = join(w.root, 'go');
  t.after(() => { if (existsSync(w.root)) writeFileSync(go, ''); });
  const first = w.start(w.payload(head, [exit0(`touch '${started}'; for i in $(seq 400); do test -f '${go}' && exit 0; sleep 0.05; done; exit 1`)]));
  await until('the first merge never ran its tests', () => existsSync(started));
  const waiting = w.start(w.payload(second.head, [exit0('true')], 'N-2'));
  let ended = false;
  void waiting.done.then(() => { ended = true; });
  await sleep(1000);
  assert.equal(ended, false, 'the second merge waits for its turn');
  assert.equal(waiting.said.log, '');
  waiting.stop();
  writeFileSync(go, '');
  const result = await first.done;
  assert.equal(result.outcome, 'merged', first.said.log);
  assert.deepEqual(await waiting.done, { outcome: 'error', detail: STOPPED });
  assert.doesNotMatch(waiting.said.log, /^\$ /m);
  assert.equal(remoteMain(w.remote.remote), result.sha);
  assert.ok(existsSync(second.wt.dir), 'the worktree is kept');
});

test('a change that is already on the main line is answered as merged after a stop, as it was built or rebased', async (t) => {
  for (const moved of [false, true]) {
    const w = world(); t.after(w.close);
    const { head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
    if (moved) pushCommit(w.remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
    const first = await w.start(w.payload(head)).done;
    assert.equal(first.outcome, 'merged');
    assert.equal(first.sha === head, !moved);
    const again = w.start(w.payload(head, [exit0('false')]));
    again.stop();
    assert.deepEqual(await again.done, first, again.said.log);
    assert.doesNotMatch(again.said.log, /^\$ /m);
    assert.equal(remoteMain(w.remote.remote), first.sha);
  }
});

test('a stop while the push is under way does not cut it off: the answer says merged', async (t) => {
  const w = world(); t.after(w.close);
  const { head } = await w.attempt({ 'src/mine.txt': 'mine\n' });
  const push = heldPush(w);
  const merge = w.start(w.payload(head));
  try {
    await until('the push never reached the remote', () => existsSync(push.started));
    merge.stop();
  } finally { push.release(); }
  assert.deepEqual(await merge.done, { outcome: 'merged', sha: head });
  assert.equal(remoteMain(w.remote.remote), head);
});

test('a merge job passes on the job\'s stop signal', async (t) => {
  const w = world(); t.after(w.close);
  const { head, theirs } = await nearbyWork(w);
  const env = (signal: AbortSignal): JobEnv => ({
    home: w.home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: () => {}, signal, now: Date.now,
  });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await runJob(env(controller.signal), w.payload(head)), { outcome: 'error', detail: STOPPED });
  assert.equal(remoteMain(w.remote.remote), theirs);
  const again = await runJob(env(new AbortController().signal), w.payload(head)) as MergeResult;
  assert.equal(again.outcome, 'merged');
  assert.equal(remoteMain(w.remote.remote), again.sha);
});

test('a stop also ends the install before the tests', { skip: process.platform === 'win32' && 'the stand-in is a script run as a program' }, async (t) => {
  const w = world(); t.after(w.close);
  const { head, theirs } = await nearbyWork(w);
  // A stand-in for bwrap, found first on PATH as the default install looks for it: it runs the command after `--`.
  const bin = join(w.root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'bwrap'), `#!${process.execPath}
const all = process.argv.slice(2), command = all.slice(all.indexOf('--') + 1);
process.exit(require('node:child_process').spawnSync(command[0], command.slice(1), { stdio: 'inherit' }).status ?? 1);
`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  t.after(() => { process.env.PATH = path; });

  const running = join(w.root, 'installing');
  const install: InstallSpec = { cmd: `touch '${running}'; sleep 30`, timeout_s: 60 };
  const merge = w.start({ ...w.payload(head, [exit0('true')]), install });
  await until('the install never ran', () => existsSync(running));
  const stoppedAt = Date.now();
  merge.stop();
  const result = await merge.done;
  assert.ok(Date.now() - stoppedAt < 10_000, `the merge took ${Date.now() - stoppedAt} ms to end`);
  assert.equal(result.outcome, 'error', merge.said.log);
  assert.match(result.detail!, /^The project's packages could not be installed: /);
  assert.doesNotMatch(merge.said.log, /^\$ true$/m, 'no test command was started');
  assert.equal(remoteMain(w.remote.remote), theirs);
});
