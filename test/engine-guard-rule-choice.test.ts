// A change refused for several rules: the owner reads about the one that matters most.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { next } from '../shared/flow.ts';
import type { GuardRule } from '../shared/guard.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const BEGINS = "Attempt 1 broke one of the project's rules for changes";
const KEPT = `${BEGINS}: it removed existing tests or parts of them, so it was stopped. It goes back to be redone with the tests kept.`;
const OFF = `${BEGINS}: it switched tests off or let only some of them run, so it was stopped. It goes back to be redone with all tests running.`;
const OTHER = `${BEGINS}, such as touching something it may not touch, so it was stopped. It goes back to be redone within the rules.`;

const block = (rule: GuardRule, path: string) => ({ rule, path, tech: `${rule}: ${path}` });

/** Builds one attempt, finishes its checks job as refused, and reads what was stored. */
function refused(t: TestContext, blocks: ReturnType<typeof block>[] | undefined) {
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock()); const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const claim = (): ClaimedJob => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] });
  finish(claim(), { outcome: 'blocked', blocks });
  return one<{ fail_tech: string; fail_plain: string }>(s.db, 'SELECT fail_tech, fail_plain FROM attempts');
}

const says = (t: TestContext, blocks: ReturnType<typeof block>[] | undefined, named: string, plain: string) => {
  const a = refused(t, blocks);
  assert.equal(a.fail_tech, `Attempt 1 refused by the change rules: ${named}`);
  assert.equal(a.fail_plain, plain);
};

const LOCKED = block('protected_path', 'locked.txt');
const OFF_BLOCK = block('test_switched_off', 'test/off.test.ts');

test('tests switched off are said before a protected file', (t) => {
  says(t, [LOCKED, OFF_BLOCK], 'test_switched_off (test/off.test.ts)', OFF);
});

test('removed test lines and deleted tests are said before a protected file', (t) => {
  says(t, [LOCKED, block('test_lines_removed', 'test/cut.test.ts')], 'test_lines_removed (test/cut.test.ts)', KEPT);
  says(t, [LOCKED, block('test_deleted', 'test/gone.test.ts')], 'test_deleted (test/gone.test.ts)', KEPT);
});

test('switched-off tests win over removed ones', (t) => {
  says(t, [block('test_deleted', 'test/gone.test.ts'), OFF_BLOCK], 'test_switched_off (test/off.test.ts)', OFF);
});

test('with no test rule the first block is said', (t) => {
  says(t, [LOCKED, block('version_changed', 'package.json')], 'protected_path (locked.txt)', OTHER);
});

test('one block is said as before', (t) => {
  says(t, [LOCKED], 'protected_path (locked.txt)', OTHER);
});

// The server turns away a refused result that names no rule, so this case asks the flow itself.
test('no blocks at all is said as before', () => {
  for (const blocks of [undefined, []]) {
    const t = next({ id: 'N-1', stage: 'tests', attemptsCount: 0, solo: false }, { id: 'a1', n: 1 },
      { type: 'checks_done', result: { outcome: 'blocked', blocks } }, { projectStage: 'development', maxAttempts: 3 });
    assert.deepEqual(t?.attemptEnd?.fail?.params, { rule: undefined, path: undefined, n: 1 });
  }
});
