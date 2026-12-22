// parseResult refuses a malformed build, checks, batch or merge result in plain terms, and keeps only the fields it knows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../shared/runner-api.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { setup } from './helpers/server.ts';
import { seedProject } from './helpers/engine.ts';

const SHA = 'a'.repeat(40);
const refuses = (kind: Parameters<typeof parseResult>[0], raw: unknown, problem: string) =>
  assert.deepEqual(parseResult(kind, raw), { ok: false, problem }, JSON.stringify(raw));

test('a build result is refused for an unknown outcome, files that are not text, a bad commit id, and a success with no commit', () => {
  const filesProblem = 'The build result must list the files changed as text.';
  refuses('build', { outcome: 'great', files_changed: [] }, 'The build result has an unknown outcome.');
  refuses('build', { outcome: 'no_change', files_changed: 'a.ts' }, filesProblem);
  refuses('build', { outcome: 'no_change', files_changed: ['a.ts', 5] }, filesProblem);
  refuses('build', { outcome: 'ok', files_changed: [], head_sha: 'not a sha' }, 'The build result has a commit that is not a commit id.');
  refuses('build', { outcome: 'no_change', files_changed: [], base_sha: 42 }, 'The build result has a base that is not a commit id.');
  refuses('build', { outcome: 'ok', files_changed: [] }, 'A build that succeeded must name the commit it made.');
});

test('a checks result is refused for an unknown outcome and a failed one with no or a malformed `failed`', () => {
  refuses('checks', { outcome: 'maybe' }, 'The checks result has an unknown outcome.');
  const failedProblem = 'A failed check must say which command failed, its exit code and the end of its output.';
  refuses('checks', { outcome: 'failed' }, failedProblem);
  refuses('checks', { outcome: 'failed', failed: 'npm test' }, failedProblem);
  refuses('checks', { outcome: 'failed', failed: { cmd: 7, exit: 1, output_tail: '' } }, failedProblem);
  refuses('checks', { outcome: 'failed', failed: { cmd: 'npm test', exit: 'one', output_tail: '' } }, failedProblem);
});

test('a batch result is refused when red with no failures or a malformed failure', () => {
  const namesProblem = 'A red batch must name the commands that failed, from 1 to 500 of them.';
  refuses('batch', { outcome: 'red' }, namesProblem);
  refuses('batch', { outcome: 'red', failures: [] }, namesProblem);
  const oneProblem = 'A failed command must have its text, what it expected and its exit code.';
  refuses('batch', { outcome: 'red', failures: [{ cmd: 'npm test', expect: 'exit0' }] }, oneProblem);
  refuses('batch', { outcome: 'red', failures: [{ cmd: '', expect: 'exit0', exit: 1 }] }, oneProblem);
  refuses('batch', { outcome: 'red', failures: [null] }, oneProblem);
});

test('a merge result is refused for an unknown outcome, a success with no commit, and files that are not text', () => {
  const filesProblem = 'The files must be a list of text.';
  refuses('merge', { outcome: 'done' }, 'The merge result has an unknown outcome.');
  refuses('merge', { outcome: 'merged' }, 'A merge that succeeded must name the commit that is now on the main line.');
  refuses('merge', { outcome: 'merged', sha: SHA, files: 'a.ts' }, filesProblem);
  refuses('merge', { outcome: 'conflict', files: [1] }, filesProblem);
});

test('an accepted result of each kind drops the keys it does not know', () => {
  const junk = { extra: 1, nested: { a: 2 } };
  assert.deepEqual(parseResult('build', { outcome: 'ok', head_sha: SHA, files_changed: ['a.ts'], ...junk }),
    { ok: true, value: { outcome: 'ok', files_changed: ['a.ts'], head_sha: SHA } });
  assert.deepEqual(parseResult('checks', { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: 'boom', more: true }, ...junk }),
    { ok: true, value: { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: 'boom' } } });
  assert.deepEqual(parseResult('batch', { outcome: 'red', failures: [{ cmd: 'npm test', expect: 'exit0', exit: null, more: true }], ...junk }),
    { ok: true, value: { outcome: 'red', failures: [{ cmd: 'npm test', expect: 'exit0', exit: null }] } });
  assert.deepEqual(parseResult('merge', { outcome: 'merged', sha: SHA, files: ['a.ts'], ...junk }),
    { ok: true, value: { outcome: 'merged', sha: SHA, files: ['a.ts'] } });
});

test('finish refuses a build that succeeded with no commit: 400 runner_result_bad, and the job is not finished', async (t) => {
  const s = setup(); t.after(s.close);
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db).code, name: 'Laptop', cores: 4 } }));
  assert.equal(joined.status, 201);
  const token = joined.json.token as string;
  seedProject(s.db, joined.json.machine_id as string);
  const claimed = await s.withToken(token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 });
  const job = claimed.json.job;
  assert.equal(job.payload.kind, 'build');
  const r = await s.withToken(token, 'POST', `/api/runner/jobs/${job.id}/finish`, { result: { outcome: 'ok', files_changed: ['a.ts'] } });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.code, 'runner_result_bad');
  const row = s.db.prepare('SELECT state FROM jobs WHERE id=?').get(job.id) as { state: string };
  assert.notEqual(row.state, 'done');
  assert.notEqual(row.state, 'failed');
});
