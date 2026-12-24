// What is said about a take-out whose result is not known stays true: after a stop, after a later search that got no
// further, and after the last try. A pre-push hook in the clone plays the lost answer, as in
// runner-push-answer-lost.test.ts. On the server, jobs are handed out by takeBisect and ended through the real finish
// path. The server's clock is fixed.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { runBisectJob } from '../runner/bisect-job.ts';
import { RunnerHome, ensureClone } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { applyBatchResult, redMainWords, startBatch } from '../server/engine/batch.ts';
import { bisectStanding, takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { finishWork } from '../server/engine/report.ts';
import type { BisectPayload, FinishRequest } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

// ---------- the runner ----------

/** A runner whose push of the revert fails; `onPush` is what the hook does then. A stop is in force once `stop` exists. */
async function stoppedPush(t: TestContext, onPush: (stop: string) => string) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-unknown-words-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'Green');
  const c1 = pushCommit(remote.remote, { 'a.txt': 'a\n' }, 'T-1');
  const red = pushCommit(remote.remote, { v: 'bad\n' }, 'T-2');
  const home = new RunnerHome(root);
  const repo = await ensureClone(home, { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' });
  const stop = join(work, 'stop');
  writeFileSync(sh(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'),
    `#!/bin/sh\n: > "${stop}"\n${onPush(stop)}\necho "the connection was lost" >&2\nexit 1\n`, { mode: 0o755 });
  const ctl = new AbortController();
  Object.defineProperty(ctl.signal, 'aborted', { get: () => existsSync(stop) });
  const env: JobEnv = { home, adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: ctl.signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } };
  const run = () => runBisectJob(env, {
    kind: 'bisect', project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' }, green, red,
    merged: [{ task_id: 'T-1', from: green, sha: c1 }, { task_id: 'T-2', from: c1, sha: red }],
    checks: [{ cmd: 'grep -qx ok v', expect: 'exit0' }], timeout_s: 20,
  });
  return { remote: remote.remote, red, run };
}

test('a job stopped after a push, with the remote out of reach, is sent as not known and not as not run', async (t) => {
  const w = await stoppedPush(t, () => 'mv "$2" "$2.away"');
  const res = await w.run();
  renameSync(`${w.remote}.away`, w.remote);
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.deepEqual(res.outcomes.map((o) => o.code), ['culprit_found', 'revert_unknown']);
  assert.equal(res.revert_sha, null);
  assert.match(res.outcomes[1]!.tech, /T-2 .*\bmain\b.*stopped.*git fetch failed: /s);
});

test('a job stopped after a push that is seen not to have arrived is still not run', async (t) => {
  const w = await stoppedPush(t, () => ':');
  const res = await w.run();
  assert.equal(res.outcome, 'not_run');
  assert.equal(remoteMain(w.remote), w.red);
});

// ---------- the server ----------

const MIN = 60_000;
const [GREEN, RED, NEXT] = ['0', 'a', 'c'].map((ch) => ch.repeat(40)) as [string, string, string];

const ran = (last: string, culprit: string | null = 'N-2'): FinishRequest => ({ result: {
  outcome: 'done', culprit, revert_sha: null, suspects: [], outcomes: [{ code: last, tech: `detail of ${last}` }],
} });
const NOT_RUN: FinishRequest = { result: { outcome: 'not_run', detail: 'detail of not_run' } };
const UNKNOWN = ran('revert_unknown');

/** The ways a search gets no further, with the technical text each leaves and the words it says by itself. */
const NOWHERE: [string, FinishRequest, string, string][] = [
  ['not_run', NOT_RUN, 'detail of not_run', 'could_not_run'],
  ['could_not_run', ran('could_not_run'), 'detail of could_not_run', 'could_not_run'],
  ['a last step error', ran('error'), 'detail of error', 'error'],
  ['an error of the runner', { error: 'the runner failed' }, 'error', 'error'],
];

const AGAIN = 'The connection was lost while the change that broke the tests was being taken back out, so VibMngr does not know yet whether that worked. It looks again.';
const LAST = 'The connection was lost while the change that broke the tests was being taken back out, so VibMngr does not know yet whether that worked. It has stopped looking. Look at the main line to see whether the change is still there.';
const GIVEN_UP = 'The main line is red. VibMngr tried three times to find the change that broke it and could not, so it has stopped trying. You can look at the machine that runs the work.';
const GIVEN_UP_FOUND = 'The main line is red. VibMngr found the change that broke it but could not finish taking it back out in three tries, and has stopped trying. Look at the main line to see whether the change is still there.';
const LINE = 'VibMngr could not find the change that broke it and has stopped looking.';
const LINE_FOUND = 'VibMngr found the change that broke it but could not finish taking it back out in three tries, and has stopped trying.';

/** No commit, task id or command. */
const PLAIN = /[0-9a-f]{7}|\b[A-Z]-\d|npm|git /;

/** A Maintained project on a running loop, red on RED, with the merged task N-2 as what broke it. */
function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha=? WHERE id='N-2'").run(T0 - 1000, RED);
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1',?,?,?,?,'red','[]')").run(RED, GREEN, T0 - 500, T0 - 400);
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  const take = () => takeBisect(ctx, new Outbox(), { id: m.machine_id });
  /** Takes the next job, which there must be, ends it, and returns the story's line about its end. */
  const attempt = (req: FinishRequest) => {
    const job = take();
    assert.ok(job, 'a bisect job is made');
    assert.deepEqual(finishWork(ctx, m.machine_id, job.id, req), { ok: true, ignored: false });
    const line = one<{ text_code: string; text_tech: string; text_plain: string }>(s.db, "SELECT text_code, text_tech, text_plain FROM events WHERE task_id IS NULL AND json_extract(data, '$.job_id')=?", job.id)!;
    assert.doesNotMatch(line.text_plain, PLAIN);
    return { ...line, payload: JSON.parse(job.payload) as BisectPayload };
  };
  /** The same after the rest. */
  const later = (req: FinishRequest) => { c.tick(30 * MIN); return attempt(req); };
  const green = () => {
    c.tick(1000);
    const id = startBatch(s.db, 'p1', NEXT, c.now)!;
    applyBatchResult(s.db, id, { result: 'green' }, c.now);
  };
  const givenUp = () => all<{ text_tech: string; text_plain: string }>(s.db, "SELECT text_tech, text_plain FROM events WHERE text_code='bisect_given_up'");
  return { s, c, take, attempt, later, green, givenUp };
}

for (const [name, req, detail, own] of NOWHERE) {
  test(`after revert_unknown, ${name} still says that it is not known`, (t) => {
    const w = world(t);
    w.attempt(UNKNOWN);
    const line = w.later(req);
    assert.equal(line.text_code, 'revert_unknown');
    assert.equal(line.text_plain, AGAIN);
    assert.equal(line.text_tech, detail);
  });

  test(`without an earlier revert_unknown, ${name} says its own words`, (t) => {
    const w = world(t);
    w.attempt(NOT_RUN);
    const line = w.later(req);
    assert.equal(line.text_code, own);
    assert.equal(line.text_plain, words(own).plain);
    assert.equal(line.text_tech, detail);
  });
}

test('the first and second revert_unknown say that it looks again, the third does not', (t) => {
  const w = world(t);
  assert.equal(w.attempt(UNKNOWN).text_plain, AGAIN);
  assert.equal(w.later(UNKNOWN).text_plain, AGAIN);
  assert.equal(w.later(UNKNOWN).text_plain, LAST);
  w.c.tick(30 * MIN);
  assert.equal(w.take(), null);
});

test('a third search that gets no further after revert_unknown does not say that it looks again', (t) => {
  const w = world(t);
  w.attempt(UNKNOWN);
  w.later(NOT_RUN);
  assert.equal(w.later(ran('could_not_run')).text_plain, LAST);
});

for (const [name, req] of NOWHERE) {
  test(`once the main line is green, ${name} after revert_unknown is followed by a look after the rest, and by no fourth job`, (t) => {
    const w = world(t);
    w.attempt(UNKNOWN);
    w.green();
    w.c.tick(30 * MIN);
    assert.equal(w.attempt(req).text_plain, AGAIN);
    w.c.tick(30 * MIN - 1);
    if (!('error' in req)) assert.equal(w.take(), null, 'the rest is not over');
    w.c.tick(1);
    const third = w.attempt(req);
    assert.equal(third.payload.only_look, 'N-2');
    assert.equal(third.text_plain, LAST);
    w.c.tick(24 * 60 * MIN);
    assert.equal(w.take(), null);
  });
}

test('a search that got no further before the main line turned green is still followed by a look', (t) => {
  const w = world(t);
  w.attempt(UNKNOWN);
  w.later(NOT_RUN);
  w.green();
  w.c.tick(30 * MIN);
  const job = w.take();
  assert.ok(job);
  assert.equal((JSON.parse(job.payload) as BisectPayload).only_look, 'N-2');
});

test('push_failed after revert_unknown ends the looking', (t) => {
  const w = world(t);
  w.attempt(UNKNOWN);
  w.green();
  w.c.tick(30 * MIN);
  w.attempt(ran('push_failed'));
  w.c.tick(24 * 60 * MIN);
  assert.equal(w.take(), null);
});

test('after 3 tries with a task on record as the cause, neither text says that the change could not be found', (t) => {
  const w = world(t);
  w.attempt(ran('could_not_run'));
  w.later(ran('could_not_run'));
  w.later(ran('could_not_run'));
  w.c.tick(30 * MIN);
  assert.equal(w.take(), null);

  const [event, ...rest] = w.givenUp();
  assert.equal(rest.length, 0);
  assert.equal(event!.text_plain, GIVEN_UP_FOUND);
  assert.match(event!.text_tech, /culprit was found/);

  assert.equal(bisectStanding(w.s.db, 'p1'), 'given_up_found');
  const line = redMainWords(w.s.db, 'p1')!;
  const why = words('red_main_why', { stage: 'maintained', search: bisectStanding(w.s.db, 'p1') });
  for (const text of [line, why]) {
    assert.ok(text.plain.endsWith(LINE_FOUND), text.plain);
    assert.match(text.tech, /a culprit was found/);
    assert.doesNotMatch(text.plain, /could not find/);
  }
  assert.doesNotMatch(why.plain, PLAIN);
});

test('after 3 tries that found no task, both texts are as before', (t) => {
  const w = world(t);
  w.attempt(NOT_RUN);
  w.later(NOT_RUN);
  w.later(NOT_RUN);
  w.c.tick(30 * MIN);
  assert.equal(w.take(), null);

  const [event] = w.givenUp();
  assert.equal(event!.text_plain, GIVEN_UP);
  assert.doesNotMatch(event!.text_tech, /culprit/);
  assert.equal(bisectStanding(w.s.db, 'p1'), 'given_up');
  const line = redMainWords(w.s.db, 'p1')!;
  assert.ok(line.plain.endsWith(LINE), line.plain);
  assert.match(line.tech, /bisect given up after 3 searches without an answer/);
});

test('without the new parameters the texts are word for word as before', () => {
  assert.equal(words('revert_unknown').plain, AGAIN);
  assert.equal(words('revert_unknown', { last: true }).plain, LAST);
  assert.equal(words('bisect_given_up').plain, GIVEN_UP);
  assert.equal(words('bisect_given_up').tech, 'red main line: the searches of this commit were lost, failed or could not run 3 times, no more jobs are made');
});
