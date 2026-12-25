// A push the code's server refuses, with the main line standing still, is told to the owner as that and not as a fault of
// the computer.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import type { MergePayload, MergeResult } from '../shared/runner-api.ts';
import { clock, one, seedProject } from './helpers/engine.ts';
import { makeRemote, remoteMain, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const SENTENCE = 'The place where the code is kept did not accept the finished change, although nobody else had changed the main line. Its rules, or what this computer is allowed to do there, have to be changed first.';
const HOOK_WORDS = 'main is protected by rule 7';
const REFUSE = `echo "${HOOK_WORDS}" >&2\nexit 1`;

/** A real bare repository with a pre-receive hook, and one built change to merge into it. */
async function merge(t: TestContext, hook: string) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'built.txt'), 'built\n'); sh(wt.dir, 'add', 'built.txt'); sh(wt.dir, 'commit', '-qm', 'the attempt');
  writeFileSync(join(remote.remote, 'hooks', 'pre-receive'), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
  const payload: MergePayload = {
    kind: 'merge', head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), project_stage: 'development', project,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  };
  return { remote, head: payload.head_sha, result: await mergeAttempt(home, payload) };
}

test('a refusal with the main line standing still has the cause, and git\'s reason in the detail', async (t) => {
  const { remote, result } = await merge(t, REFUSE);
  assert.deepEqual([result.outcome, result.cause], ['error', 'push_refused']);
  assert.match(result.detail!, /although the main line did not move: /);
  assert.ok(result.detail!.includes(HOOK_WORDS), result.detail);
  assert.equal(remoteMain(remote.remote), remote.seed);
});

test('a main line that moves before every push has its own cause', async (t) => {
  // Git keeps a hook from moving a ref while the pushed objects are set aside, so the hook leaves that state first.
  const { result } = await merge(t, [
    'unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'git update-ref refs/heads/main "$(git commit-tree "refs/heads/main^{tree}" -p refs/heads/main -m moved)"',
    'exit 1',
  ].join('\n'));
  assert.match(result.detail!, /kept moving/);
  assert.equal(result.cause, 'main_moving');
});

test('a main line that cannot be fetched after the last push gives no cause', async (t) => {
  // The third push leaves the repository without its HEAD, so the look that follows fails.
  const { result } = await merge(t, `echo x >> pushes\nif [ "$(wc -l < pushes)" -ge 3 ]; then mv HEAD HEAD.gone; fi\n${REFUSE}`);
  assert.equal(result.outcome, 'error');
  assert.match(result.detail!, /^The push to main was refused 3 times: /);
  assert.equal('cause' in result, false);
});

test('a push refused once that then goes through is merged, with no cause', async (t) => {
  const { remote, head, result } = await merge(t, `if [ ! -e refused ]; then touch refused; ${REFUSE}; fi`);
  assert.deepEqual(result, { outcome: 'merged', sha: head });
  assert.equal(remoteMain(remote.remote), head);
});

/** The real server, one task taken through build, tests and review, with every merge answered by `refusal`. */
async function untilAsked(t: TestContext, refusal: MergeResult) {
  const s = setup(); t.after(s.close);
  const c = clock(); s.app.engine.now = () => c.now;
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db, c.now).code, name: 'Laptop', cores: 4 } }));
  assert.equal(joined.status, 201, JSON.stringify(joined.json));
  seedProject(s.db, joined.json.machine_id as string, { files: ['one'] });
  const results: Record<string, unknown> = {
    build: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] },
    checks: { outcome: 'passed' },
    review: { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'Fine.' } },
    merge: refusal,
  };
  const asked = () => one<{ body_code: string; body_tech: string; body_plain: string } | undefined>(s.db, 'SELECT body_code, body_tech, body_plain FROM questions');
  const plain: string[] = [];
  for (let jobs = 0; !asked() && jobs < 40; jobs++) {
    c.tick(30 * 60_000);
    const claimed = await s.withToken(joined.json.token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 });
    const { id, payload } = claimed.json.job;
    const done = await s.withToken(joined.json.token, 'POST', `/api/runner/jobs/${id}/finish`, { result: results[payload.kind] });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    // Every plain text as it stands after this job, since a later step replaces some.
    for (const row of s.db.prepare('SELECT fail_plain AS p FROM attempts UNION ALL SELECT text_plain FROM events UNION ALL SELECT cause_plain FROM phases UNION ALL SELECT body_plain FROM questions').all() as { p: string | null }[]) if (row.p) plain.push(row.p);
  }
  return { s, question: asked()!, plain };
}

test('the attempt and the question say what happened, and nothing of git\'s', async (t) => {
  const { result } = await merge(t, REFUSE);
  const { s, question, plain } = await untilAsked(t, result);
  const a = one<{ outcome: string; counted: number; fail_code: string; fail_tech: string; fail_plain: string }>(s.db, 'SELECT outcome, counted, fail_code, fail_tech, fail_plain FROM attempts ORDER BY n DESC');
  assert.deepEqual([a.outcome, a.counted, a.fail_code], ['env_failed', 0, 'env_failed']);
  assert.equal(one<{ n: number }>(s.db, "SELECT attempts_count AS n FROM tasks WHERE id='N-1'").n, 0);
  assert.ok(a.fail_plain.startsWith(SENTENCE), a.fail_plain);
  assert.equal(question.body_code, 'question_env_cap');
  assert.ok(question.body_plain.startsWith(SENTENCE), question.body_plain);
  for (const text of [a.fail_plain, question.body_plain]) assert.doesNotMatch(text, /Something on the computer went wrong/);
  for (const tech of [a.fail_tech, question.body_tech]) assert.ok(tech.includes(HOOK_WORDS), tech);
  for (const text of plain) {
    assert.doesNotMatch(text, /\bpush|\bgit\b|refs\/|\//i, text);
    assert.ok(!text.includes(HOOK_WORDS), text);
  }
});
