// While a step is tried again, the owner reads what really stopped it, not that the computer went wrong. The server is real
// (over HTTP) and every job is answered by hand; time passes on the server's clock.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { RETRY_AFTER_MS, stepRetryHold, taskHold } from '../server/engine/hold.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import { MERGE_CAUSES } from '../shared/runner-api.ts';
import type { MergeCause } from '../shared/runner-api.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import { clock, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const SENTENCE: Record<MergeCause, string> = {
  memory: 'The computer stopped the tests, most likely because it ran out of memory.',
  shutdown: 'The tests were cut off, as happens when the computer shuts down.',
  too_long: 'The tests took longer than this project allows, so they were stopped. The limit is under "How it is tested" on the Checks and approvals page.',
  no_start: 'The tests could not be started on the computer.',
  no_sandbox: 'The computer cannot keep the tests inside the project folder, so they were not run. Ask whoever looks after it to set that up.',
  packages: 'The project\'s packages could not be installed. Check how they are installed, under "How it is tested" on the Checks and approvals page.',
  code_not_fetched: 'The place where the code is kept did not answer, or did not let this computer in, so this computer could not get the code.',
  push_refused: 'The place where the code is kept did not accept the finished change, although nobody else had changed the main line. Its rules, or what this computer is allowed to do there, have to be changed first.',
  main_moving: 'Other changes kept reaching the main line while this finished change was being added, so it did not get in.',
  code_unreachable: 'The place where the code is kept did not answer, or did not let this computer in, so the finished change could not be added.',
};

const BUILT = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const PASSED = { outcome: 'passed' };
const REVIEWED = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'Fine.' } };
const couldNotRun = (cause?: string) => ({ outcome: 'could_not_run', detail: 'the tests did not finish', ...(cause ? { cause } : {}) });
const notMerged = (cause?: string) => ({ outcome: 'error', detail: 'the merge did not finish', ...(cause ? { cause } : {}) });

type Wait = { cause_code: string; cause_tech: string; cause_plain: string };

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); s.app.engine.now = () => c.now;
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db, c.now).code, name: 'Laptop', cores: 4 } }));
  assert.equal(joined.status, 201, JSON.stringify(joined.json));
  seedProject(s.db, joined.json.machine_id as string, { files: ['one'] });
  await s.login();
  const claim = async () => (await s.withToken(joined.json.token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 })).json.job as { id: string; payload: { kind: string } } | null;
  const w = {
    s, c, claim,
    /** Takes the next job, which is of this kind, and answers it. */
    async answer(kind: string, result: object) {
      const job = await claim();
      assert.equal(job?.payload.kind, kind);
      const done = await s.withToken(joined.json.token, 'POST', `/api/runner/jobs/${job!.id}/finish`, { result });
      assert.equal(done.status, 200, JSON.stringify(done.json));
    },
    /** Takes the next job and never answers it, until its lease is over; then the computer asks again. */
    async lose(kind: string) {
      assert.equal((await claim())?.payload.kind, kind);
      c.tick(s.app.engine.leaseMs + 1000);
      assert.equal(expireLeases(s.app.engine).length, 1);
      assert.equal(await claim(), null, 'it rests first');
    },
    rest: () => c.tick(RETRY_AFTER_MS),
    wait: () => one<Wait>(s.db, "SELECT cause_code, cause_tech, cause_plain FROM phases WHERE task_id='N-1' AND ended_at IS NULL"),
    card: async () => ((await s.call('GET', '/api/tasks/N-1')).json as { status: { tech: string; plain: string } }).status,
    now: async () => JSON.stringify((await s.call('GET', `/api/now?since=${c.now - (c.now % 86_400_000)}`)).json),
    line: () => one<{ text_tech: string; text_plain: string }>(s.db, "SELECT text_tech, text_plain FROM events WHERE text_code='step_retry' ORDER BY rowid DESC LIMIT 1"),
    attemptId: () => one<{ id: string }>(s.db, "SELECT id FROM attempts WHERE task_id='N-1' ORDER BY n DESC LIMIT 1").id,
  };
  return w;
}
type World = Awaited<ReturnType<typeof world>>;

/** A sentence as it stands inside a JSON answer. */
const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
const keptText = (step: 'tests' | 'merge', at: string, cause?: MergeCause) => {
  const runs = step === 'tests' ? 'the tests run' : 'the merge runs';
  return cause
    ? `${SENTENCE[cause]} The change is finished and kept, and only ${runs} again at ${at}.`
    : `The change is finished and kept. Something on the computer went wrong during the ${step}, so only ${runs} again at ${at}.`;
};
const lineText = (step: 'tests' | 'merge', cause?: MergeCause) =>
  `${cause ? SENTENCE[cause] : `Something went wrong during the ${step}.`} The finished change is kept and only the ${step === 'tests' ? 'tests run' : 'merge runs'} again. It does not count against the task.`;

/** The wait, the task's card, Now and the history line all say this cause, and a claim during the rest changes nothing. */
async function saysCause(w: World, step: 'tests' | 'merge', cause: MergeCause) {
  const expected = keptText(step, timeOfDay(w.c.now + RETRY_AFTER_MS), cause);
  const before = w.wait();
  assert.equal(before.cause_code, 'waiting_retry_kept');
  assert.equal(before.cause_plain, expected);
  assert.match(before.cause_tech, new RegExp(`^retry of the ${step} only after an environment failure, not before \\d\\d:\\d\\d: change kept$`));
  assert.equal(w.line().text_plain, lineText(step, cause));
  w.c.tick(60_000);
  assert.equal(await w.claim(), null, 'it rests');
  assert.deepEqual(w.wait(), before);
  assert.ok((await w.card()).plain.includes(expected));
  const now = await w.now();
  assert.ok(now.includes(inJson(SENTENCE[cause])), now);
  for (const text of [before.cause_plain, w.line().text_plain, (await w.card()).plain, now]) assert.doesNotMatch(text, /went wrong/);
}

test('a refused merge says that it was refused, in the wait, on the card, on Now and in the history', async (t) => {
  const w = await world(t);
  await w.answer('build', BUILT);
  await w.answer('checks', PASSED);
  await w.answer('review', REVIEWED);
  await w.answer('merge', notMerged('push_refused'));
  await saysCause(w, 'merge', 'push_refused');
});

for (const cause of ['memory', 'packages'] as const) {
  test(`tests that ended with '${cause}' say so while they wait, and so does the task after the last try`, async (t) => {
    const w = await world(t);
    await w.answer('build', BUILT);
    await w.answer('checks', couldNotRun(cause));
    await saysCause(w, 'tests', cause);
    for (let i = 0; i < ENV_FAILED_CAP; i++) { w.rest(); await w.answer('checks', couldNotRun(cause)); }
    assert.equal(one<{ outcome: string }>(w.s.db, "SELECT outcome FROM attempts WHERE task_id='N-1'").outcome, 'env_failed');
    assert.equal(await w.claim(), null, 'the task rests');
    const wait = w.wait();
    assert.equal(wait.cause_code, 'waiting_retry');
    assert.match(wait.cause_plain, /This waits a few minutes before the next try at \d\d:\d\d\.$/);
    assert.ok(wait.cause_plain.startsWith(`${SENTENCE[cause]} This waits`), wait.cause_plain);
  });
}

test('a build that could not install the packages says so while the task rests', async (t) => {
  const w = await world(t);
  await w.answer('build', { outcome: 'env_failed', cause: 'packages', detail: 'the install failed', files_changed: [] });
  const at = timeOfDay(w.c.now + RETRY_AFTER_MS);
  assert.equal(await w.claim(), null);
  assert.equal(w.wait().cause_plain, `${SENTENCE.packages} This waits a few minutes before the next try at ${at}.`);
  assert.match(w.wait().cause_tech, /^retry after an environment failure, not before \d\d:\d\d$/);
});

test('a run without a cause, or with one the server does not know, gives the general texts', async (t) => {
  for (const cause of [undefined, 'gremlins']) {
    const w = await world(t);
    await w.answer('build', BUILT);
    await w.answer('checks', couldNotRun(cause));
    assert.equal(w.wait().cause_plain, keptText('tests', timeOfDay(w.c.now + RETRY_AFTER_MS)));
    assert.equal(w.line().text_plain, lineText('tests'));
  }
});

test('a lost run after one that had a cause has no cause, while it waits and after the last try', async (t) => {
  const w = await world(t);
  await w.answer('build', BUILT);
  for (let i = 0; i < ENV_FAILED_CAP; i++) { await w.answer('checks', couldNotRun('memory')); w.rest(); }
  const lastWithCause = w.wait();
  assert.ok(lastWithCause.cause_plain.startsWith(SENTENCE.memory), lastWithCause.cause_plain);

  // One lost run short of the end: the wait is the one for the lost run alone.
  const open = await world(t);
  await open.answer('build', BUILT);
  await open.answer('checks', couldNotRun('memory'));
  open.rest();
  await open.lose('checks');
  assert.equal(open.wait().cause_code, 'waiting_retry_kept');
  assert.match(open.wait().cause_plain, /^The change is finished and kept\. Something on the computer went wrong during the tests, /);

  await w.lose('checks');
  assert.equal(one<{ outcome: string }>(w.s.db, "SELECT outcome FROM attempts WHERE task_id='N-1'").outcome, 'env_failed');
  assert.equal(w.wait().cause_code, 'waiting_retry');
  assert.match(w.wait().cause_plain, /^Something on the computer went wrong, so this waits a few minutes before the next try at \d\d:\d\d\.$/);
});

test('a damaged stored result does not throw and names no cause', async (t) => {
  const w = await world(t);
  await w.answer('build', BUILT);
  await w.answer('checks', couldNotRun('memory'));
  w.s.db.exec('PRAGMA ignore_check_constraints=ON');
  w.s.db.prepare("UPDATE jobs SET result='{broken' WHERE kind='checks' AND state='done'").run();
  const kept = stepRetryHold(w.s.db, w.attemptId(), w.c.now, 'tests');
  assert.equal(kept?.phase.cause?.params.cause, undefined);
  assert.equal(kept?.phase.cause?.code, 'waiting_retry_kept');

  w.s.db.prepare("UPDATE attempts SET ended_at=?, outcome='env_failed'").run(w.c.now);
  const hold = taskHold(w.s.db, { id: 'N-1', assignee_person_id: null }, [], w.c.now);
  assert.equal(hold?.phase.cause?.code, 'waiting_retry');
  assert.equal(hold?.phase.cause?.params.cause, undefined);
});

test('the technical texts are the same with and without a cause, and every plain text stays short', () => {
  const until = timeOfDay(Date.UTC(2026, 11, 23, 14, 5));
  for (const cause of MERGE_CAUSES) {
    for (const step of ['tests', 'review', 'merge']) {
      for (const time of [until, undefined]) {
        for (const [code, params] of [['waiting_retry_kept', { step, until: time }], ['waiting_retry', { until: time }], ['step_retry', { n: 1, step, detail: 'exit 143' }]] as const) {
          const bare = words(code, params);
          const told = words(code, { ...params, cause });
          assert.equal(told.tech, bare.tech, code);
          assert.ok(told.plain.startsWith(`${SENTENCE[cause]} `), told.plain);
          assert.ok(told.plain.length < 400, `${told.plain.length}: ${told.plain}`);
          assert.deepEqual(words(code, { ...params, cause: 'gremlins' }), bare, code);
        }
      }
    }
  }
  assert.equal(words('waiting_retry_kept', { step: 'merge', cause: 'push_refused' }).plain,
    `${SENTENCE.push_refused} The change is finished and kept, and only the merge runs again.`);
  assert.equal(words('waiting_retry', { cause: 'memory' }).plain, `${SENTENCE.memory} This waits a few minutes before the next try.`);
  assert.equal(words('waiting_retry', { until }).plain, 'Something on the computer went wrong, so this waits a few minutes before the next try at 14:05.');
});
