// The answer of a model, the message of a caught error and git's reason are cut before the job ends, and a cut through a
// key leaves a part of it that is no longer recognised. So each is hidden first and cut afterwards. Boundary value
// testing: the key stands at places across each edge. Every key here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { RunnerHome, createWorktree, git } from '../runner/git.ts';
import { runBuild, runChecksJob, runMerge, runReview, runRoleJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { ChecksPayload, MergePayload, RoleInfo } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const scripted = { skip: process.platform === 'win32' && 'the hooks are shell scripts' };

/** Capitals and digits that stand nowhere else in the texts built here. */
const KEY = 'made-up-KEY-Q7Z9X3W5V1J8';
/** What a cut can leave behind: the start of the key where the start of a text is kept, its end where the end is. */
const noPiece = (text: string, where: string) => {
  for (const piece of [KEY.slice(0, 5), KEY.slice(-10)]) assert.ok(!text.includes(piece), `${where}: a piece of the key is left`);
};

/** A text whose first `n` characters end `k` characters before the key does: 0 keeps the whole key, its length none of it. */
function across(n: number, k: number): { text: string; hidden: string } {
  const before = `${'b'.repeat(n - KEY.length + k - 1)} `, after = ` ${'.'.repeat(50)}`;
  return { text: `${before}${KEY}${after}`, hidden: `${before}***${after}` };
}

const offsets = Array.from({ length: KEY.length + 1 }, (_, k) => k);
/** Half of the key outside, one character outside, one character inside. */
const FEW = [Math.floor(KEY.length / 2), 1, KEY.length - 1];

const role: RoleInfo = { provider_kind: 'stand-in', model: null, tier: 'standard', effort: 'low' };
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false };

/** A remote, a runner's folder and a job whose AI answers with what `answer` holds at the time. */
function world(t: TestContext, edits = true) {
  const remote = makeRemote(), base = tempDir('vibmngr-answer-');
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const home = new RunnerHome(join(base, 'runner'));
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const answer: { now: Partial<RoleResult> } = { now: {} };
  const adapter: ProviderAdapter = {
    kind: 'stand-in',
    capabilities: { edits, shell: edits, structured: true, reportsCost: false, reportsLimits: false },
    models: () => [{ id: 'stand-in-model', tier: 'standard', label: 'Stand-in' }],
    check: async () => ({ ok: true, tech: 'a stand-in', plain: 'A stand-in.' }),
    run: async () => ({ state: 'ok', text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0, ...answer.now }),
  };
  let log = '';
  const env: JobEnv = {
    home, adapters: registryOf([adapter]), defaultAdapter: null, secrets: {}, hide: [KEY], emit: () => {}, log: (s) => { log += s; },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' },
  };
  /** A commit of an attempt that writes `files`. */
  const change = async (files: Record<string, string> = { 'built.txt': 'built\n' }) => {
    const wt = await createWorktree(home, project, 'N-1', 1);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(wt.dir, path)), { recursive: true });
      writeFileSync(join(wt.dir, path), content);
    }
    sh(wt.dir, 'add', '-A');
    sh(wt.dir, 'commit', '-q', '-m', 'The attempt');
    return { dir: wt.dir, head: sh(wt.dir, 'rev-parse', 'HEAD') };
  };
  /** The same job when it has no list of texts to hide: every text must then be the plain cut of what was said. */
  const plain: JobEnv = { ...env, hide: undefined };
  const build = (e: JobEnv = env) => runBuild(e, { kind: 'build', project, attempt, task, role, last_failure: null, max_seconds: 30, max_usd: null });
  const review = (head: string, e: JobEnv = env) => runReview(e, { kind: 'review', project, attempt, task, role, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null });
  const lookAt = (e: JobEnv = env) => runRoleJob(e, {
    kind: 'role', role_name: 'start', person_id: null, provider_id: 'pr1', project, prompt: 'Ask.', schema: {}, role, max_seconds: 30, max_usd: null, talk: { idea: 'An app', answered: [] },
  });
  const checks = (head: string, o: Partial<ChecksPayload> = {}, e: JobEnv = env) => runChecksJob(e, {
    kind: 'checks', project, attempt, task, base_sha: remote.seed, head_sha: head, timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [], ...o,
  });
  return { remote, home, project, env, plain, answer, change, build, review, lookAt, checks, log: () => log, clearLog: () => { log = ''; } };
}

test('a run that ends in an error leaves no piece of a key in the detail of a build, a review or a role job', async (t) => {
  const w = world(t);
  const { head } = await w.change();
  for (const k of offsets) {
    // The review first: a build of the same attempt makes its files anew.
    const short = across(500, k);
    w.answer.now = { state: 'error', text: short.text };
    const reviewed = await w.review(head);
    assert.equal(reviewed.detail, `The review ended in "error". ${short.hidden.slice(0, 500)}`.trim(), `review, ${k} characters outside`);
    const asked = await w.lookAt();
    assert.equal(asked.detail, `The question agent's run ended in "error". ${short.hidden.slice(0, 500)}`.trim(), `role job, ${k} characters outside`);
    noPiece(`${reviewed.detail}${asked.detail}`, `review and role job, ${k} characters outside`);
  }
  for (const k of offsets) {
    const long = across(1000, k);
    w.answer.now = { state: 'error', text: long.text };
    const built = await w.build();
    assert.equal(built.outcome, 'error');
    assert.equal(built.detail, long.hidden.slice(0, 1000), `build, ${k} characters outside`);
    noPiece(built.detail!, `build, ${k} characters outside`);
  }
});

test('without `hide` the detail of a run that ends in an error is the plain cut of what it said', async (t) => {
  const w = world(t);
  const { head } = await w.change();
  for (const k of FEW) {
    const short = across(500, k), where = `${k} characters outside`;
    w.answer.now = { state: 'error', text: short.text };
    assert.equal((await w.review(head, w.plain)).detail, `The review ended in "error". ${short.text.slice(0, 500)}`.trim(), `review, ${where}`);
    assert.equal((await w.lookAt(w.plain)).detail, `The question agent's run ended in "error". ${short.text.slice(0, 500)}`.trim(), `role job, ${where}`);
  }
  for (const k of FEW) {
    const long = across(1000, k);
    w.answer.now = { state: 'error', text: long.text };
    assert.equal((await w.build(w.plain)).detail, long.text.slice(0, 1000), `build, ${k} characters outside`);
  }
});

test('a run that ends in env_failed leaves no piece of a key in the detail', async (t) => {
  const w = world(t);
  const { head } = await w.change();
  for (const k of offsets) {
    const { text, hidden } = across(1000, k);
    w.answer.now = { state: 'env_failed', text };
    const results: { outcome: string; detail?: string }[] = [await w.review(head), await w.lookAt()];
    results.push(await w.build());
    for (const [i, r] of results.entries()) {
      const where = `${['review', 'role job', 'build'][i]}, ${k} characters outside`;
      assert.equal(r.outcome, 'env_failed', where);
      assert.equal(r.detail, hidden.slice(0, 1000), where);
      noPiece(r.detail!, where);
    }
  }
  for (const k of FEW) {
    const { text } = across(1000, k);
    w.answer.now = { state: 'env_failed', text };
    const results: { detail?: string }[] = [await w.review(head, w.plain), await w.lookAt(w.plain)];
    results.push(await w.build(w.plain));
    for (const [i, r] of results.entries()) assert.equal(r.detail, text.slice(0, 1000), `${['review', 'role job', 'build'][i]} without \`hide\`, ${k} characters outside`);
  }
});

test('a question of the engineer leaves no piece of a key, and a short one without a key is as it was asked', async (t) => {
  const w = world(t);
  for (const k of offsets) {
    const { text, hidden } = across(2000, k);
    w.answer.now = { structured: { needs_you: text } };
    const r = await w.build();
    assert.equal(r.outcome, 'needs_you');
    assert.equal(r.question, hidden.slice(0, 2000), `${k} characters outside`);
    noPiece(r.question!, `${k} characters outside`);
  }
  for (const k of FEW) {
    const { text } = across(2000, k);
    w.answer.now = { structured: { needs_you: text } };
    assert.equal((await w.build(w.plain)).question, text.slice(0, 2000), `without \`hide\`, ${k} characters outside`);
  }
  w.answer.now = { structured: { needs_you: '  Which colour should it be?\n' } };
  assert.equal((await w.build()).question, 'Which colour should it be?');
  assert.equal((await w.build(w.plain)).question, 'Which colour should it be?');
  // A run that says nothing still gives no detail.
  w.answer.now = { state: 'error', text: '' };
  assert.equal((await w.build()).detail, undefined);
});

test('the summary over lock files too big to read leaves no piece of a key', async (t) => {
  const w = world(t, false);
  const { head } = await w.change({ 'package-lock.json': `${'x'.repeat(130_000)}\n` });
  const lead = 'The lock files were too big to read in full, so only the places they get packages from were checked. ';
  for (const k of FEW) {
    const { text, hidden } = across(4000 - lead.length, k);
    w.answer.now = { structured: { pass: true, summary: text, findings: [] } };
    const r = await w.review(head);
    assert.equal(r.verdict!.summary, (lead + hidden).slice(0, 4000), `${k} characters outside`);
    noPiece(r.verdict!.summary, `${k} characters outside`);
    assert.equal((await w.review(head, w.plain)).verdict!.summary, (lead + text).slice(0, 4000), `without \`hide\`, ${k} characters outside`);
  }
});

test('the message of a caught error leaves no piece of a key', async (t) => {
  const w = world(t);
  const { head } = await w.change();
  // git quotes a setting that it cannot read as a number. A first run shows where in the message the key then stands.
  const unread = async (value: string, e: JobEnv = w.env) => {
    sh(w.home.repoDir(w.project), 'config', 'status.renameLimit', value);
    const r = await w.checks(head, {}, e);
    assert.equal(r.outcome, 'could_not_run');
    return r.detail!;
  };
  const probe = await unread(KEY);
  assert.match(probe, /^The change could not be held against the project's rules/);
  const start = probe.indexOf('***');
  assert.ok(start > 0, probe);
  for (const k of FEW) {
    const filler = 'b'.repeat(1000 - KEY.length + k - start);
    const detail = await unread(`${filler}${KEY}`);
    assert.equal(detail, `${probe.slice(0, start)}${filler}***${probe.slice(start + 3)}`.slice(0, 1000), `${k} characters outside`);
    noPiece(detail, `${k} characters outside`);
    assert.equal(await unread(`${filler}${KEY}`, w.plain), `${probe.slice(0, start)}${filler}${KEY}${probe.slice(start + 3)}`.slice(0, 1000), `without \`hide\`, ${k} characters outside`);
  }
});

test('long file names of the engineer that hold a key leave no piece of it', scripted, async (t) => {
  const w = world(t);
  const folder = 'd'.repeat(250);
  // A file git does not track, which the tests job names: its path crosses the 500 characters that are given.
  for (const k of FEW) {
    const { dir, head } = await w.change();
    const inner = 'e'.repeat(500 - KEY.length + k - folder.length - 2);
    mkdirSync(join(dir, folder, inner), { recursive: true });
    writeFileSync(join(dir, folder, inner, KEY), 'left\n');
    w.clearLog();
    const r = await w.checks(head, { task: { ...task, checks: [{ cmd: 'exit 1', expect: 'exit0' }] } });
    assert.ok(r.failed!.output_tail.endsWith(`: ${`${folder}/${inner}/***`.slice(0, 500)}`), `${k} characters outside: ${r.failed!.output_tail}`);
    noPiece(`${r.failed!.output_tail}${w.log()}`, `${k} characters outside`);
    // The same file once more, for a job without `hide`: the first run removed it, and its folder.
    const again = await w.change();
    mkdirSync(join(again.dir, folder, inner), { recursive: true });
    writeFileSync(join(again.dir, folder, inner, KEY), 'left\n');
    const plain = await w.checks(again.head, { task: { ...task, checks: [{ cmd: 'exit 1', expect: 'exit0' }] } }, w.plain);
    assert.ok(plain.failed!.output_tail.endsWith(`: ${`${folder}/${inner}/${KEY}`.slice(0, 500)}`), `without \`hide\`, ${k} characters outside: ${plain.failed!.output_tail}`);
  }
  // A committed file that a rule refuses: the path of the broken rule crosses its 1,000 characters.
  for (const k of FEW) {
    const parts = [folder, folder, folder];
    parts.push('e'.repeat(1000 - KEY.length + k - parts.join('/').length - 2), KEY);
    const { head } = await w.change({ [parts.join('/')]: 'new\n' });
    const r = await w.checks(head, { protectedGlobs: ['*'] });
    assert.equal(r.outcome, 'blocked');
    assert.equal(r.blocks![0]!.path, `${parts.slice(0, -1).join('/')}/***`.slice(0, 1000), `${k} characters outside`);
    noPiece(r.blocks![0]!.path!, `${k} characters outside`);
    assert.equal((await w.checks(head, { protectedGlobs: ['*'] }, w.plain)).blocks![0]!.path, parts.join('/').slice(0, 1000), `without \`hide\`, ${k} characters outside`);
  }
});

/** A merge of one commit, and hooks that print a file and refuse. */
async function merging(t: TestContext) {
  const w = world(t);
  const { dir, head } = await w.change();
  const said = join(w.home.root, '..', 'said');
  const payload: MergePayload = { kind: 'merge', head_sha: head, project_stage: 'development', project: w.project, attempt, task };
  const refuseWith = (hook: string) => writeFileSync(hook, `#!/bin/sh\ncat "${said}" >&2\nexit 1\n`, { mode: 0o755 });
  const merge = async (hide?: readonly string[]) => {
    let log = '';
    const r = await mergeAttempt(w.home, payload, (s) => { log += s; }, undefined, undefined, hide);
    return { ...r, log };
  };
  return { ...w, dir, head, said, payload, refuseWith, merge };
}

const DETAIL_MAX = 4000;
const oneLine = (text: string) => text.replace(/\s*[\r\n]\s*/g, ' / ');

test('a push the remote refuses with a long message leaves no piece of a key in the detail or the job log', scripted, async (t) => {
  const w = await merging(t);
  w.refuseWith(join(w.remote.remote, 'hooks', 'pre-receive'));
  const lead = 'The push to main was refused 3 times, although the main line did not move: ';
  /** The message with `after` characters behind the key, and all that git says about the refusal. */
  const refusal = async (after: number) => {
    writeFileSync(w.said, `${'b'.repeat(500)} ${KEY}${'.'.repeat(after)}\n`);
    return (await git(w.dir, ['push', 'origin', `${w.head}:refs/heads/main`], { allowFail: true })).err.trim();
  };
  const probe = await refusal(0);
  /** What git says after the key besides the dots: the same for every push here. */
  const rest = probe.length - probe.indexOf(KEY) - KEY.length;
  const expected = (whole: string) => {
    const reason = whole.slice(-DETAIL_MAX);
    return {
      detail: lead + reason.slice(-(DETAIL_MAX - lead.length)),
      log: `push refused (${oneLine(reason)}); trying again\n`.repeat(2) + `push refused (${oneLine(reason)})\n`,
    };
  };
  for (const edge of [DETAIL_MAX, DETAIL_MAX - lead.length]) {
    for (const k of FEW) {
      const where = `the last ${edge} characters, ${k} of the key outside`;
      const whole = await refusal(edge - (KEY.length - k) - rest);
      assert.equal(whole.length - whole.indexOf(KEY) - k, edge, where);

      const hidden = await w.merge([KEY]);
      assert.equal(hidden.outcome, 'error', where);
      assert.deepEqual({ detail: hidden.detail, log: hidden.log }, expected(whole.replaceAll(KEY, '***')), where);
      noPiece(`${hidden.detail}${hidden.log}`, where);

      // Without `hide` the detail and the log are what git said, cut as before.
      const plain = await w.merge();
      assert.deepEqual({ detail: plain.detail, log: plain.log }, expected(whole), where);
    }
  }
  // The job hands its own list to the merge.
  w.clearLog();
  const whole = await refusal(DETAIL_MAX - KEY.length / 2 - rest);
  const r = await runMerge(w.env, w.payload);
  assert.equal(r.detail, expected(whole.replaceAll(KEY, '***')).detail);
  noPiece(`${r.detail}${w.log()}`, 'the merge job');
});

test('a rebase that fails without a clash leaves no piece of a key in git\'s reason', scripted, async (t) => {
  const w = await merging(t);
  pushCommit(w.remote.remote, { 'theirs.txt': 'theirs\n' }, 'newer work');
  w.refuseWith(join(w.home.repoDir(w.project), '.git', 'hooks', 'pre-rebase'));
  const lead = 'The change could not be put on top of the newer work on main. No file clashes, and nothing was pushed. Git said: ';
  // git says one line of its own after what the hook printed; a first run shows how long it is.
  writeFileSync(w.said, `${KEY}\n`);
  const probe = (await w.merge()).detail!;
  assert.ok(probe.startsWith(`${lead}${KEY}\n`), probe);
  const rest = probe.length - lead.length - KEY.length;
  for (const k of FEW) {
    const after = DETAIL_MAX - lead.length - (KEY.length - k) - rest;
    writeFileSync(w.said, `${'b'.repeat(500)} ${KEY}${'.'.repeat(after)}\n`);
    const plain = await w.merge();
    assert.equal(plain.detail, `${lead}${KEY.slice(k)}${'.'.repeat(after)}${probe.slice(-rest)}`, `${k} characters outside`);
    const r = await w.merge([KEY]);
    const hidden = `${'b'.repeat(500)} ***${'.'.repeat(after)}${probe.slice(-rest)}`;
    assert.equal(r.detail, lead + hidden.slice(-(DETAIL_MAX - lead.length)), `${k} characters outside`);
    noPiece(`${r.detail}${r.log}`, `${k} characters outside`);
  }
});
