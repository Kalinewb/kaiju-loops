// Taking a change back out when the connection is lost: once a push was tried and the main line cannot be looked at, the
// search ends as not known ('revert_unknown'), never as "nothing was taken out", and another search follows. A revert
// that stands again, because the revert of it was reverted, counts. A pre-push hook in the clone plays the lost answer,
// as in runner-push-answer-lost.test.ts.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { BisectResult, MergedTask } from '../runner/bisect.ts';
import { RunnerHome, ensureClone } from '../runner/git.ts';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ChecksResult, FinishRequest } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

/** The remote's folder is moved away: from then on neither a fetch nor a push reaches it. */
const OUT_OF_REACH = 'mv "$2" "$2.away"';

/**
 * Every push from the clone fails. Try number `arrivesOn` reaches the remote first; 0 means none does. `after` is what
 * happens once a try is over, before the caller can look.
 */
function losePushes(clone: string, arrivesOn: number, after: { arrived?: string; refused?: string } = {}) {
  const hooks = sh(clone, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks');
  const count = join(hooks, 'tries');
  const file = join(hooks, 'pre-push');
  writeFileSync(file, [
    '#!/bin/sh',
    'read local_ref local_sha remote_ref remote_sha',
    `echo x >> "${count}"`,
    `if [ "$(wc -l < "${count}")" -eq ${arrivesOn} ]; then`,
    '  git push -q --no-verify "$2" "$local_sha:$remote_ref" || exit 2',
    `  ${after.arrived ?? ':'}`,
    'else',
    `  ${after.refused ?? ':'}`,
    'fi',
    'echo "the connection was lost" >&2',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  return {
    tries: () => (existsSync(count) ? readFileSync(count, 'utf8').split('\n').filter(Boolean).length : 0),
    heal: () => rmSync(file),
  };
}

const PASSED: ChecksResult = { outcome: 'passed' };
const FAILED: ChecksResult = { outcome: 'failed', failed: { cmd: 'grep -qx ok v', exit: 1, output_tail: 'v is not ok' } };
const SUBJECT = 'Revert L-2: it broke the tests on main';

/** Three merges, the second of which breaks the suite (the file `v` must read "ok"). */
async function broken(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-unknown-test-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'base');
  const repo = await ensureClone(new RunnerHome(root), { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' });
  const merged: MergedTask[] = [];
  const merge = (taskId: string, files: Record<string, string>) => {
    const from = remoteMain(remote.remote);
    merged.push({ taskId, from, sha: pushCommit(remote.remote, files, `${taskId} work`) });
  };
  merge('L-1', { a: 'one\n' });
  merge('L-2', { v: 'broken\n' });
  merge('L-3', { b: 'three\n' });
  const red = remoteMain(remote.remote);
  /** `during` runs with every suite run, so after the first look at the remote and before the revert. */
  const run = (during: () => void = () => {}) => bisectAndRevert({
    repo, mainBranch: 'main', green, red, merged: [...merged], workDir: work,
    suite: async (dir) => { during(); return readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? PASSED : FAILED; },
  });
  /** Reverts a commit of the main line with git's own revert, in git's own words. */
  const gitRevert = (commit: string) => {
    const clone = tempDir('vibmngr-revert-');
    try {
      sh(clone, 'clone', '-q', remote.remote, '.');
      sh(clone, 'revert', '--no-edit', commit);
      sh(clone, 'push', '-q', 'origin', 'HEAD:main');
      return sh(clone, 'rev-parse', 'HEAD');
    } finally { rmSync(clone, { recursive: true, force: true }); }
  };
  const away = () => { if (existsSync(remote.remote)) renameSync(remote.remote, `${remote.remote}.away`); };
  const back = () => renameSync(`${remote.remote}.away`, remote.remote);
  return { remote: remote.remote, repo, red, run, gitRevert, away, back };
}

const codes = (r: BisectResult) => r.outcomes.map((o) => o.code);

/** The search ended without knowing whether the change is out, and says nothing that claims it is not. */
function notKnown(r: BisectResult) {
  assert.deepEqual(codes(r), ['culprit_found', 'revert_unknown']);
  assert.equal(r.culprit, 'L-2');
  assert.equal(r.revertSha, null);
  const last = r.outcomes[1]!;
  assert.equal(last.plain, words('revert_unknown').plain);
  assert.doesNotMatch(last.plain, /nothing was taken|still there/i);
  assert.match(last.tech, /L-2 .*\bmain\b.*git fetch failed: /s, 'the task, the main line and git\'s reason');
}

for (const [name, push] of [['first', 1], ['third and last', 3]] as const) {
  test(`the ${name} push arrives, its answer is lost and the remote is out of reach: not known, and the next search finds the revert`, async (t) => {
    const w = await broken(t);
    const hook = losePushes(w.repo, push, { arrived: OUT_OF_REACH });
    const r = await w.run();
    notKnown(r);
    assert.equal(hook.tries(), push);

    w.back();
    const revert = remoteMain(w.remote);
    assert.equal(sh(w.remote, 'log', '-1', '--format=%s', revert), SUBJECT, 'the push had arrived');
    const again = await w.run();
    assert.deepEqual(codes(again), ['culprit_found', 'reverted']);
    assert.equal(again.revertSha, revert);
    assert.equal(remoteMain(w.remote), revert);
    assert.equal(hook.tries(), push, 'nothing more is pushed');
  });
}

test('the push did not arrive and the remote is out of reach: not known, and the next search takes the change out', async (t) => {
  const w = await broken(t);
  const hook = losePushes(w.repo, 0, { refused: OUT_OF_REACH });
  const r = await w.run();
  notKnown(r);
  assert.equal(hook.tries(), 1);

  w.back();
  hook.heal();
  assert.equal(remoteMain(w.remote), w.red, 'nothing had arrived');
  const again = await w.run();
  assert.deepEqual(codes(again), ['culprit_found', 'reverted']);
  assert.equal(again.revertSha, remoteMain(w.remote));
  assert.equal(sh(w.remote, 'show', 'main:v'), 'ok');
});

test('a remote that is out of reach before any push was tried ends as an error', async (t) => {
  const w = await broken(t);
  const hook = losePushes(w.repo, 0);
  const r = await w.run(w.away);
  assert.deepEqual(codes(r), ['culprit_found', 'error']);
  assert.match(r.outcomes[1]!.tech, /git fetch failed/);
  assert.equal(r.revertSha, null);
  assert.equal(hook.tries(), 0);
});

test('a revert whose revert was reverted stands again and counts, also when later work changed the same lines', async (t) => {
  const w = await broken(t);
  const first = await w.run();
  w.gitRevert(w.gitRevert(first.revertSha!));
  assert.equal(sh(w.remote, 'show', 'main:v'), 'ok', 'the change is out again');
  const tip = pushCommit(w.remote, { v: 'changed since\n' }, 'later work');

  const r = await w.run();
  assert.deepEqual(codes(r), ['culprit_found', 'reverted']);
  assert.equal(r.revertSha, first.revertSha);
  assert.equal(remoteMain(w.remote), tip);
});

// ---------- on the server ----------

const MIN = 60_000;
const [GREEN, RED, REVERT] = ['0', 'a', 'b'].map((ch) => ch.repeat(40)) as [string, string, string];
const ran = (last: string, revertSha: string | null = null): FinishRequest => ({ result: {
  outcome: 'done', culprit: 'N-2', revert_sha: revertSha, suspects: [], outcomes: ['culprit_found', last].map((code) => ({ code, tech: code })),
} });

test('after a search that does not know, the next one comes 30 minutes later, and its revert puts the task back to ready', (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=? WHERE id='N-2'").run(T0 - 1000, RED);
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1',?,?,?,?,'red','[]')")
    .run(RED, GREEN, T0 - 500, T0 - 400);
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  const take = () => takeBisect(ctx, new Outbox(), { id: m.machine_id });
  const stage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-2'")!.stage;
  const attempt = (req: FinishRequest) => {
    const job = take();
    assert.ok(job, 'a bisect job is made');
    assert.deepEqual(finishWork(ctx, m.machine_id, job.id, req), { ok: true, ignored: false });
  };

  attempt(ran('revert_unknown'));
  assert.equal(stage(), 'merged');
  assert.equal(take(), null, 'none at once');
  c.tick(30 * MIN - 1);
  assert.equal(take(), null);
  c.tick(1);
  attempt(ran('reverted', REVERT));
  assert.equal(stage(), 'ready');
  c.tick(24 * 60 * MIN);
  assert.equal(take(), null, 'the search is over');
});
