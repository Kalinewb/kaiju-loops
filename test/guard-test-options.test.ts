// The rule against switched-off tests reads the options of the test itself, and says in plain words what happened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { checkGuard } from '../shared/guard.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const PATH = 'test/a.test.ts';
const run = (status: 'A' | 'M', line: string) => checkGuard({
  changes: [{ status, path: PATH, addedLines: [line], removedLines: [] }], uncommitted: false, task: {},
  config: { protectedGlobs: [], ownerOnlyGlobs: [], testGlobs: ['test/*'] },
});
const rules = (status: 'A' | 'M', line: string) => run(status, line).map((b) => b.rule);
const refused = (line: string) => assert.deepEqual(rules('M', line), ['test_switched_off'], line);
const passes = (line: string) => assert.deepEqual(rules('M', line), [], line);

const ONLY = [
  "test('a', { timeout: 5, only: true }, async () => {",
  "it.each(rows)('a', { only: true }, fn);",
  "test('a', () => {}, { only: true });",
  '  { timeout: 5, only: true },',
  '  timeout: 5, only: true,',
];
const SKIP = [
  '  { timeout: 5, skip: true },',
  '  timeout: 5, skip: true,',
  "it.each(rows)('a', { skip: true }, fn);",
  "it.each([{ a: 1 }, { a: 2 }])('a', { todo: true }, fn);",
  "it.each`a | b`('a', { skip: true }, fn);",
  "test('a', { timeout: 5, skip }, fn);",
  "test('a', () => {}, { skip: true });",
  "test('a', async () => { await x(); }, { timeout: 5, skip: true });",
  "test('a', function () { run(); }, { skip: true });",
  '}, { timeout: 5, skip: true });',
  "test('a', { env: { A: 1 }, retry: [1, 2], skip: true }, fn);",
  "test('a', process.env.CI ? { skip: true } : {}, fn);",
  "test('a', (process.env.CI ? { skip: true } : {}), fn);",
  "test('a', { timeout: 5, skip",
  "test('a', { \"todo\": 'later' }, fn);",
  "describe('s', () => { it('a', { skip: true }, fn); });",
];

test('a key that is only data inside a test passes', () => {
  for (const line of [
    "test('pages', () => page(rows, { skip: 10 }));",
    "test('a', () => { const p = { offset: 1, skip: 10 }; });",
    "test('a', () => ({ only: 1 }));",
    "it.each([{ skip: 1 }])('a', fn);",
    "it.each(rows)('a', () => page({ skip: 1 }));",
    "test('a', async ({ skip }) => {",
    "test('a', function ({ only }) {",
    "test('a', { page: { skip: 10 } }, fn);",
    "test('a', { tags: [{ only: 1 }] }, fn);",
    "test('a', fn); const p = { skip: 1 };",
    "test('a', { timeout: 5, skip: false }, fn);",
    '  { timeout: 5, only: false },',
    '  { page: { offset: 1, skip: 10 } },',
    '  timeout: 5, run: () => ({ skip: 1 }),',
  ]) passes(line);
});

test('an option of the test counts at any place among its keys', () => {
  for (const line of [...SKIP, ...ONLY]) refused(line);
});

test('a quote in a pattern after => does not hide what follows it', () => {
  refused("const f = (s) => /'/.test(s); test.only('a', fn);");
  passes('const f = (s) => /test.only(x)/.test(s);');
});

test('in a new file only the forms that narrow the run are refused', () => {
  for (const line of ONLY) assert.deepEqual(rules('A', line), ['test_switched_off'], line);
  for (const line of SKIP) assert.deepEqual(rules('A', line), [], line);
});

const BEGINS = "Attempt 1 broke one of the project's rules for changes";
const KEPT = `${BEGINS}: it removed existing tests or parts of them, so it was stopped. It goes back to be redone with the tests kept.`;
const OFF = `${BEGINS}: it switched tests off or let only some of them run, so it was stopped. It goes back to be redone with all tests running.`;
const OTHER = `${BEGINS}, such as touching something it may not touch, so it was stopped. It goes back to be redone within the rules.`;

test('the plain text says what happened for the test rules, without a file or a rule name', () => {
  const cases: [string | undefined, string][] = [
    ['test_deleted', KEPT], ['test_lines_removed', KEPT], ['test_switched_off', OFF], ['protected_path', `${BEGINS}: it changed a protected file, so it was stopped. It goes back to be redone with that file left alone.`], [undefined, OTHER], ['something_new', OTHER],
  ];
  for (const [rule, plain] of cases) {
    const said = words('guard_blocked', { n: 1, rule, path: PATH });
    assert.equal(said.plain, plain, String(rule));
    assert.equal(said.tech, `Attempt 1 refused by the change rules: ${rule ?? 'a rule'} (${PATH})`);
    assert.doesNotMatch(said.plain, /a\.test|_/);
  }
});

test('an attempt refused for a switched-off test stores the new plain text and the same technical one', (t) => {
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock()); const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const claim = (): ClaimedJob => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] });
  finish(claim(), { outcome: 'blocked', blocks: run('M', "test.skip('a', fn);") });
  const a = one<{ fail_tech: string; fail_plain: string }>(s.db, 'SELECT fail_tech, fail_plain FROM attempts');
  assert.equal(a.fail_tech, `Attempt 1 refused by the change rules: test_switched_off (${PATH})`);
  assert.equal(a.fail_plain, OFF);
});
