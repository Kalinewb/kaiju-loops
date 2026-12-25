// A merge that did not get in because other changes kept reaching the main line, or because the server the code is kept on
// did not answer, says so to the owner and does not send them to look for a fault of the computer. State transition
// testing: the same failure through each place it can happen, and on through the server to the last try.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { MergePayload, MergeResult } from '../shared/runner-api.ts';
import { clock, one, seedProject } from './helpers/engine.ts';
import { makeRemote, remoteMain, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the hooks are shell scripts' };

const MOVING = 'Other changes kept reaching the main line while this finished change was being added, so it did not get in.';
const UNREACHABLE = 'The place where the code is kept did not answer, or did not let this computer in, so the finished change could not be added.';
/** Git keeps a hook from moving a ref while the pushed objects are set aside, so the hook leaves that state first. */
const MOVE_MAIN = [
  'unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'git update-ref refs/heads/main "$(git commit-tree "refs/heads/main^{tree}" -p refs/heads/main -m moved)"',
  'exit 1',
].join('\n');

/** A real bare repository and one built change, ready to merge. */
async function world(t: TestContext) {
  const remote = makeRemote(), root = tempDir('vibmngr-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  writeFileSync(join(wt.dir, 'built.txt'), 'built\n'); sh(wt.dir, 'add', 'built.txt'); sh(wt.dir, 'commit', '-qm', 'the attempt');
  const payload: MergePayload = {
    kind: 'merge', head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), project_stage: 'development', project,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [], files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  };
  const gone = `${remote.remote}.moved`;
  const said: string[] = [];
  return {
    remote, home, payload, gone, said,
    hook: (script: string) => writeFileSync(join(remote.remote, 'hooks', 'pre-receive'), `#!/bin/sh\n${script}\n`, { mode: 0o755 }),
    merge: (signal?: AbortSignal) => mergeAttempt(home, payload, (text) => said.push(text), undefined, undefined, undefined, signal),
  };
}

test('a main line that moves before every push has its own cause', scripted, async (t) => {
  const w = await world(t);
  w.hook(MOVE_MAIN);
  const r = await w.merge();
  assert.deepEqual(r, { outcome: 'error', detail: 'The push to main was refused 3 times because the main line kept moving.', cause: 'main_moving' });
});

test('a repository that was moved away is unreachable, with git\'s reason, and nothing is pushed', async (t) => {
  const w = await world(t);
  renameSync(w.remote.remote, w.gone);
  const r = await w.merge();
  assert.deepEqual([r.outcome, r.cause], ['error', 'code_unreachable']);
  assert.match(r.detail!, /^git fetch failed: /);
  assert.match(r.detail!, /does not appear to be a git repository|Could not read from remote/);
  assert.equal(remoteMain(w.gone), w.remote.seed);
});

test('a repository that goes away between two tries is unreachable too', scripted, async (t) => {
  const w = await world(t);
  w.hook(`mv "$(pwd -P)" "${w.gone}"\nexit 1`);
  const r = await w.merge();
  assert.deepEqual([r.outcome, r.cause], ['error', 'code_unreachable']);
  assert.match(r.detail!, /^git fetch failed: /);
  assert.equal(remoteMain(w.gone), w.remote.seed);
});

test('a damaged record of the main line in the clone, with the address answering, has no cause', async (t) => {
  const w = await world(t);
  writeFileSync(join(w.home.repoDir(w.payload.project), '.git', 'refs', 'remotes', 'origin', 'main'), 'not a commit\n\u0000\u0001');
  const r = await w.merge();
  assert.equal(r.outcome, 'error', JSON.stringify(r));
  assert.match(r.detail!, /^git fetch failed: /);
  assert.equal('cause' in r, false);
  assert.equal(remoteMain(w.remote.remote), w.remote.seed);
});

test('a stopped job is not asked about and gets no cause', async (t) => {
  const w = await world(t);
  renameSync(w.remote.remote, w.gone);
  const stop = new AbortController();
  stop.abort();
  const r = await w.merge(stop.signal);
  assert.equal(r.outcome, 'error');
  assert.equal('cause' in r, false);
});

test('a password in the address is not readable in the answer or in the log', async (t) => {
  const w = await world(t);
  const password = 'made-up-Q7Z9X3W5V1J8';
  // Nothing listens on port 1, so the connection is refused at once.
  w.payload.project.repo_url = `http://someone:${password}@127.0.0.1:1/x.git`;
  const r = await w.merge();
  assert.deepEqual([r.outcome, r.cause], ['error', 'code_unreachable']);
  assert.ok(!JSON.stringify(r).includes(password), r.detail);
  assert.ok(!w.said.join('').includes(password), w.said.join(''));
});

/** The real server, one task taken through build, tests and review, with every merge answered by `answer`. */
async function untilAsked(t: TestContext, answer: MergeResult) {
  const s = setup(); t.after(s.close);
  const c = clock(); s.app.engine.now = () => c.now;
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db, c.now).code, name: 'Laptop', cores: 4 } }));
  assert.equal(joined.status, 201, JSON.stringify(joined.json));
  seedProject(s.db, joined.json.machine_id as string, { files: ['one'] });
  const results: Record<string, unknown> = {
    build: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] },
    checks: { outcome: 'passed' },
    review: { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'Fine.' } },
    merge: answer,
  };
  const asked = () => one<{ body_tech: string; body_plain: string } | undefined>(s.db, 'SELECT body_tech, body_plain FROM questions');
  const rows = (sql: string) => (s.db.prepare(sql).all() as { p: string | null }[]).flatMap((row) => (row.p ? [row.p] : []));
  const waits: string[] = [], lines: string[] = [], plain: string[] = [];
  for (let jobs = 0; !asked() && jobs < 40; jobs++) {
    c.tick(30 * 60_000);
    const claimed = await s.withToken(joined.json.token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 });
    const { id, payload } = claimed.json.job;
    const done = await s.withToken(joined.json.token, 'POST', `/api/runner/jobs/${id}/finish`, { result: results[payload.kind] });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    // Every plain text as it stands after this job, since a later step replaces some.
    const wait = rows('SELECT cause_plain AS p FROM phases'), line = rows('SELECT text_plain AS p FROM events');
    if (!asked()) { waits.push(...wait); lines.push(...line); }
    plain.push(...wait, ...line, ...rows('SELECT fail_plain AS p FROM attempts'), ...rows('SELECT body_plain AS p FROM questions'));
  }
  const attempt = one<{ fail_tech: string; fail_plain: string }>(s.db, 'SELECT fail_tech, fail_plain FROM attempts ORDER BY n DESC');
  return { attempt, question: asked()!, waits, lines, plain };
}

for (const [cause, sentence] of [['main_moving', MOVING], ['code_unreachable', UNREACHABLE]] as const) {
  test(`'${cause}' is said by the wait, the history, the attempt and the question`, scripted, async (t) => {
    const w = await world(t);
    if (cause === 'main_moving') w.hook(MOVE_MAIN); else renameSync(w.remote.remote, w.gone);
    const result = await w.merge();
    assert.equal(result.cause, cause);
    const { attempt, question, waits, lines, plain } = await untilAsked(t, result);
    for (const [where, texts] of [['wait', waits], ['history', lines]] as const) {
      assert.ok(texts.some((text) => text.startsWith(sentence)), `${where}: ${texts.join(' | ')}`);
    }
    assert.ok(attempt.fail_plain.startsWith(sentence), attempt.fail_plain);
    assert.ok(question.body_plain.startsWith(sentence), question.body_plain);
    for (const tech of [attempt.fail_tech, question.body_tech]) assert.ok(tech.includes(result.detail!.slice(-60)), tech);
    for (const text of plain) {
      assert.doesNotMatch(text, /Something on the computer went wrong/);
      assert.doesNotMatch(text, /\/|\\|\bpush|\bgit\b|\bfetch|\brepository\b|fatal|refs/i, text);
    }
  });
}

test('both causes are kept for a merge and left out for tests and a build', () => {
  const taken = (kind: 'merge' | 'checks' | 'build', raw: object) => {
    const parsed = parseResult(kind, raw);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    return (parsed.value as { cause?: string }).cause;
  };
  for (const cause of ['main_moving', 'code_unreachable']) {
    assert.equal(taken('merge', { outcome: 'error', cause }), cause);
    assert.equal(taken('checks', { outcome: 'could_not_run', cause }), undefined);
    assert.equal(taken('build', { outcome: 'env_failed', files_changed: [], cause }), undefined);
  }
});
