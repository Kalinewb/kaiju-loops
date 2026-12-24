// git's error output and an agent's error text can quote an address with a sign-in that no list of keys knows. The details
// of a result are stored on the server and shown on screens, so the sign-in in such an address is hidden there, before the
// text is cut: after a cut an address may have lost its scheme or its '@' and is no longer recognised. Sensitive data
// exposure, with boundary value testing: the password stands at places across each edge. Every password here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { runChecks } from '../runner/checks.ts';
import { hideForConsole, hideInAddresses, hideOnConsole } from '../runner/console.ts';
import { RunnerHome, createWorktree, git } from '../runner/git.ts';
import { installPackages } from '../runner/install.ts';
import { runBuild, runMerge, runReview, runRoleJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { mergeAttempt } from '../runner/merge.ts';
import type { MergePayload, RoleInfo } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const scripted = { skip: process.platform === 'win32' && 'the hooks are shell scripts' };

/** Capitals and digits that stand nowhere else in the texts built here. It is in no list of texts to hide. */
const PASSWORD = 'made-up-Q7Z9X3W5V1J8';
const BEFORE = 'https://someone:', AFTER = '@example.com/x.git';
const ADDRESS = `${BEFORE}${PASSWORD}${AFTER}`;
const HIDDEN = `${BEFORE}***${AFTER}`;
/** A key the job does know. */
const KEY = 'made-up-KEY-H4K6M2P8R0T3';

/** Not even five characters of the password, wherever they were taken from. */
function noPiece(text: string, where: string) {
  for (let at = 0; at + 5 <= PASSWORD.length; at++) assert.ok(!text.includes(PASSWORD.slice(at, at + 5)), `${where}: a piece of the password is left in ${text.slice(0, 200)} … ${text.slice(-200)}`);
}
/** The password is gone and the text still says which place it was about. */
function hiddenAddress(text: string | undefined, where: string, host = 'example.com') {
  noPiece(text!, where);
  assert.ok(text!.includes(host), `${where}: the host is named in ${text}`);
}

/**
 * How many characters of the address stand on the far side of a cut: in front of it where the end of a text is kept,
 * behind it where the start is kept. Around the middle of the password, its last character, the '@' and what follows.
 */
const ACROSS = [BEFORE.length + PASSWORD.length / 2, BEFORE.length + PASSWORD.length - 1, BEFORE.length + PASSWORD.length, BEFORE.length + PASSWORD.length + 1];
/** A text of which the first `limit` characters end after `k` characters of the address. */
const startKept = (limit: number, k: number) => `${'b'.repeat(limit - k - 1)} ${ADDRESS} ${'.'.repeat(50)}`;

const role: RoleInfo = { provider_kind: 'stand-in', model: null, tier: 'standard', effort: 'low' };
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false };

/** A remote, a runner's folder and a job whose AI answers with what `answer` holds at the time. */
function world(t: TestContext) {
  const remote = makeRemote(), base = tempDir('vibmngr-address-');
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const home = new RunnerHome(join(base, 'runner'));
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const answer: { now: Partial<RoleResult> } = { now: {} };
  const adapter: ProviderAdapter = {
    kind: 'stand-in',
    capabilities: { edits: true, shell: true, structured: true, reportsCost: false, reportsLimits: false },
    models: () => [{ id: 'stand-in-model', tier: 'standard', label: 'Stand-in' }],
    check: async () => ({ ok: true, tech: 'a stand-in', plain: 'A stand-in.' }),
    run: async () => ({ state: 'ok', text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0, ...answer.now }),
  };
  let log = '';
  const env: JobEnv = {
    home, adapters: registryOf([adapter]), defaultAdapter: null, secrets: {}, hide: [KEY], emit: () => {}, log: (s) => { log += s; },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' },
  };
  /** A commit of an attempt. */
  const change = async () => {
    const wt = await createWorktree(home, project, 'N-1', 1);
    mkdirSync(wt.dir, { recursive: true });
    writeFileSync(join(wt.dir, 'built.txt'), 'built\n');
    sh(wt.dir, 'add', '-A');
    sh(wt.dir, 'commit', '-q', '-m', 'The attempt');
    return { dir: wt.dir, head: sh(wt.dir, 'rev-parse', 'HEAD') };
  };
  const build = () => runBuild(env, { kind: 'build', project, attempt, task, role, last_failure: null, max_seconds: 30, max_usd: null });
  const review = (head: string) => runReview(env, { kind: 'review', project, attempt, task, role, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null });
  const lookAt = () => runRoleJob(env, {
    kind: 'role', role_name: 'start', person_id: null, provider_id: 'pr1', project, prompt: 'Ask.', schema: {}, role, max_seconds: 30, max_usd: null, talk: { idea: 'An app', answered: [] },
  });
  return { remote, home, project, env, answer, change, build, review, lookAt, log: () => log };
}

test('a build, a review and a role run that end in an error or in env_failed hide the password of a quoted address', async (t) => {
  const w = world(t);
  const { head } = await w.change();
  for (const state of ['error', 'env_failed'] as const) {
    w.answer.now = { state, text: `fatal: could not read from '${ADDRESS}'` };
    // The review first: a build of the same attempt makes its files anew.
    const results: { outcome: string; detail?: string }[] = [await w.review(head), await w.lookAt()];
    results.push(await w.build());
    for (const [i, r] of results.entries()) {
      const where = `${['review', 'role job', 'build'][i]}, ${state}`;
      assert.equal(r.outcome, state, where);
      hiddenAddress(r.detail, where);
      assert.ok(r.detail!.includes(`fatal: could not read from '${HIDDEN}'`), `${where}: ${r.detail}`);
    }
  }
});

test('a question of the engineer hides the password of a quoted address', async (t) => {
  const w = world(t);
  w.answer.now = { structured: { needs_you: `May I use ${ADDRESS}?` } };
  const r = await w.build();
  assert.equal(r.question, `May I use ${HIDDEN}?`);
});

test('where the start of a text is kept, a cut through an address leaves no piece of its password', async (t) => {
  const w = world(t);
  const { head } = await w.change();
  for (const k of ACROSS) {
    w.answer.now = { state: 'error', text: startKept(500, k) };
    noPiece((await w.review(head)).detail!, `review, ${k} characters in front of the cut`);
    noPiece((await w.lookAt()).detail!, `role job, ${k} characters in front of the cut`);
    w.answer.now = { state: 'env_failed', text: startKept(1000, k) };
    noPiece((await w.lookAt()).detail!, `role job env_failed, ${k} characters in front of the cut`);
    w.answer.now = { state: 'error', text: startKept(1000, k) };
    noPiece((await w.build()).detail!, `build, ${k} characters in front of the cut`);
  }
});

/** A merge of one commit, and hooks that print a file and refuse. */
async function merging(t: TestContext) {
  const w = world(t);
  const { dir, head } = await w.change();
  const said = join(w.home.root, '..', 'said');
  const payload: MergePayload = { kind: 'merge', head_sha: head, project_stage: 'development', project: w.project, attempt, task };
  const refuseWith = (hook: string) => writeFileSync(hook, `#!/bin/sh\ncat "${said}" >&2\nexit 1\n`, { mode: 0o755 });
  const merge = async (p: MergePayload = payload, install?: () => Promise<string | null>) => {
    let log = '';
    const r = await mergeAttempt(w.home, p, (s) => { log += s; }, undefined, install, [KEY]);
    return { ...r, log };
  };
  return { ...w, dir, head, said, payload, refuseWith, merge };
}

const DETAIL_MAX = 4000;
const PUSH_LEAD = 'The push to main was refused 3 times, although the main line did not move: ';
const REBASE_LEAD = 'The change could not be put on top of the newer work on main. No file clashes, and nothing was pushed. Git said: ';

test('a push the remote refuses with an address in its message leaves the password out of the detail and the job log', scripted, async (t) => {
  const w = await merging(t);
  w.refuseWith(join(w.remote.remote, 'hooks', 'pre-receive'));
  writeFileSync(w.said, `no right to write to ${ADDRESS} with ${KEY}\n`);
  const r = await w.merge();
  assert.equal(r.outcome, 'error');
  hiddenAddress(r.detail, 'detail');
  hiddenAddress(r.log, 'job log');
  assert.ok(r.log.split('\n').some((line) => line.startsWith('push refused (') && line.includes(`no right to write to ${HIDDEN} with ***`)), r.log);
  assert.ok(r.detail!.includes(`no right to write to ${HIDDEN} with ***`), r.detail);
  // The job hands the merge its own list and gets the same.
  const job = await runMerge(w.env, w.payload);
  assert.equal(job.detail, r.detail);
  noPiece(w.log(), 'the merge job');

  // The end of git's reason is kept, at two cuts one after the other: the address stands across each of them.
  const refusal = async (after: number) => {
    writeFileSync(w.said, `${'b'.repeat(500)} ${ADDRESS} ${'.'.repeat(after)}\n`);
    return (await git(w.dir, ['push', 'origin', `${w.head}:refs/heads/main`], { allowFail: true })).err.trim();
  };
  const probe = await refusal(1);
  const rest = probe.length - probe.indexOf(ADDRESS) - ADDRESS.length - 1;
  for (const edge of [DETAIL_MAX, DETAIL_MAX - PUSH_LEAD.length]) {
    for (const k of ACROSS) {
      const where = `the last ${edge} characters, ${k} of the address in front of them`;
      const whole = await refusal(edge - (ADDRESS.length - k) - rest);
      assert.equal(whole.length - whole.indexOf(ADDRESS) - k, edge, where);
      const cut = await w.merge();
      assert.ok(cut.detail!.startsWith(PUSH_LEAD), where);
      noPiece(`${cut.detail}${cut.log}`, where);
    }
  }
});

test('a rebase that fails without a clash leaves the password of an address out of the detail and the job log', scripted, async (t) => {
  const w = await merging(t);
  pushCommit(w.remote.remote, { 'theirs.txt': 'theirs\n' }, 'newer work');
  w.refuseWith(join(w.home.repoDir(w.project), '.git', 'hooks', 'pre-rebase'));
  writeFileSync(w.said, `not from ${ADDRESS}\n`);
  const r = await w.merge();
  assert.equal(r.outcome, 'error');
  assert.ok(r.detail!.startsWith(`${REBASE_LEAD}not from ${HIDDEN}`), r.detail);
  hiddenAddress(r.log, 'job log');

  writeFileSync(w.said, `${ADDRESS}\n`);
  // git says one line of its own after what the hook printed; a first run shows how long it is.
  const probe = (await w.merge()).detail!;
  const rest = probe.length - REBASE_LEAD.length - HIDDEN.length;
  for (const edge of [DETAIL_MAX, DETAIL_MAX - REBASE_LEAD.length]) {
    for (const k of ACROSS) {
      const where = `the last ${edge} characters, ${k} of the address in front of them`;
      writeFileSync(w.said, `${'b'.repeat(500)} ${ADDRESS} ${'.'.repeat(edge - (ADDRESS.length - k) - rest - 1)}\n`);
      const cut = await w.merge();
      noPiece(`${cut.detail}${cut.log}`, where);
    }
  }
});

test('a clone address that cannot be reached is named without its password', async (t) => {
  const w = await merging(t);
  // git leaves the sign-in out of what it says about an ordinary address. With a '/' in the password that is not
  // percent-encoded it cannot read the address, and quotes all of it.
  const password = PASSWORD.replace('-up-', '-up/');
  const project = { ...w.project, key: 'M', repo_url: `https://someone:${password}@127.0.0.1:1/x.git` };
  const r = await w.merge({ ...w.payload, project });
  assert.equal(r.outcome, 'error');
  assert.ok(!r.detail!.includes(password) && !r.detail!.includes('Q7Z9X'), r.detail);
  assert.match(r.detail!, /^git clone failed: .*127\.0\.0\.1:1/s);
});

test('the other errors a merge passes on hide the password of a quoted address', async (t) => {
  const w = await merging(t);
  // Getting the files of the attempt: git quotes the commit it cannot find. The attempt has no branch yet.
  const noFiles = await w.merge({ ...w.payload, task: { ...task, id: 'N-2' }, head_sha: ADDRESS });
  assert.equal(noFiles.outcome, 'error');
  hiddenAddress(noFiles.detail, 'the files of the attempt');
  // Anything that fails later: here the install before the tests run again, which a newer change nearby asks for.
  pushCommit(w.remote.remote, { 'theirs.txt': 'theirs\n' }, 'newer work');
  const later = await w.merge({ ...w.payload, task: { ...task, checks: [{ cmd: 'exit 0', expect: 'exit0' }] } }, async () => {
    throw new Error(`could not reach ${ADDRESS} with ${KEY}`);
  });
  assert.equal(later.outcome, 'error');
  assert.equal(later.detail, `could not reach ${HIDDEN} with ***`);
});

/** Tests that could not start because what keeps them in failed with `message`. */
const couldNotStart = (message: string, dir: string) => runChecks([{ cmd: 'exit 0', expect: 'exit0' }], {
  cwd: dir, sandbox: async () => { throw new Error(message); }, timeoutS: 30, hide: [KEY],
});

test('tests that could not start quote an address without its password, also across the cut', async (t) => {
  const dir = tempDir('vibmngr-address-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal((await couldNotStart(`no way to ${ADDRESS} with ${KEY}`, dir)).result.detail, `no way to ${HIDDEN} with ***`);
  for (const k of ACROSS) noPiece((await couldNotStart(startKept(4000, k), dir)).result.detail!, `${k} characters in front of the cut`);
});

test('an install that fails to start quotes an address without its password', async (t) => {
  const w = world(t);
  const { dir } = await w.change();
  const install = { cmd: 'exit 0', timeout_s: 30 };
  /** An install that fails on a project that has no package files: the main line gets one, so that the failure counts. */
  pushCommit(w.remote.remote, { 'package.json': '{}\n' }, 'packages');
  const { dir: fresh } = await w.change();
  assert.equal(fresh, dir);
  const notStarted = async (message: string) => {
    let log = '';
    // What keeps the command in cannot be asked whether it is there, so the command never starts.
    const failed = await installPackages(
      { home: w.home, hide: [KEY], log: (s) => { log += s; }, sandbox: { platform: 'linux', available: () => { throw new Error(message); } } }, dir, 'main', install);
    return { failed: failed!, log };
  };
  const r = await notStarted(`no way to ${ADDRESS} with ${KEY}`);
  assert.ok(r.failed.startsWith(`The project's packages could not be installed: no way to ${HIDDEN} with ***`), r.failed);
  noPiece(r.log, 'job log');
  // The reason is cut to its first 600 characters.
  for (const k of ACROSS) {
    const cut = await notStarted(startKept(600, k));
    noPiece(`${cut.failed}${cut.log}`, `${k} characters in front of the cut`);
  }
});

test('an install that fails on an error of its own quotes an address without its password, also across the cut', async (t) => {
  const w = world(t);
  const { dir } = await w.change();
  const lead = `The project's packages could not be installed: `;
  /** The first line of the job log fails with `message`, which the install then gives back. */
  const broken = async (message: string) => {
    let first = true, log = '';
    const failed = await installPackages({ home: w.home, hide: [KEY], log: (s) => {
      if (first) { first = false; throw new Error(message); }
      log += s;
    } }, dir, 'main', { cmd: 'exit 0', timeout_s: 30 });
    return { failed: failed!, log };
  };
  const r = await broken(`no way to ${ADDRESS} with ${KEY}`);
  assert.equal(r.failed, `${lead}no way to ${HIDDEN} with ***`);
  assert.equal(r.log, `${r.failed}\n`);
  for (const k of ACROSS) {
    const cut = await broken(startKept(4000 - lead.length, k));
    noPiece(`${cut.failed}${cut.log}`, `${k} characters in front of the cut`);
  }
});

test('an address that is already hidden stays as it is, also twice in a row', () => {
  for (const address of [
    'https://name:***@host/x.git', 'https://name:***@host:8443/x.git', 'https://***@host/x.git', 'https://***:***@host/x.git',
    "fatal: unable to access 'https://name:***@host/x.git': refused", 'at https://name:***@host/x.git.',
  ]) {
    for (const hide of [hideInAddresses, hideForConsole]) {
      assert.equal(hide(address), address, `${hide.name} of ${address}`);
      assert.equal(hide(hide(address)), address, `${hide.name} twice of ${address}`);
    }
  }
  for (const hide of [hideInAddresses, hideForConsole]) {
    assert.equal(hide(hide(ADDRESS)), HIDDEN, hide.name);
    // One that is hidden beside one that is not.
    assert.equal(hide(`https://name:***@host/x.git then ${ADDRESS}`), `https://name:***@host/x.git then ${HIDDEN}`, hide.name);
  }
});

test('an address without a sign-in and an ordinary text are unchanged', () => {
  for (const text of [
    'https://example.com/x.git', 'https://example.com:8443/a/b?page=2#top', 'ssh://git@example.com/x.git',
    'note: ask someone@example.com at 10:30', 'error: expected a ":" before "@"', 'git@example.com:org/project.git', '',
  ]) {
    assert.equal(hideInAddresses(text), text, text);
    assert.equal(hideForConsole(text), text, text);
  }
});

test('a very long word does not hold up the search, and an address behind digits or in one is still found', () => {
  const word = 'a'.repeat(200_000);
  const started = performance.now();
  assert.equal(hideInAddresses(`${word} ${ADDRESS}`), `${word} ${HIDDEN}`);
  assert.equal(hideInAddresses(word), word);
  // Searched from every letter, this takes about a minute.
  assert.ok(performance.now() - started < 10_000, 'the search took too long');
  for (const before of ['1', '12.', '-', 'see:', 'x=', '(']) assert.equal(hideInAddresses(`${before}${ADDRESS}`), `${before}${HIDDEN}`, before);
});

test('only hideForConsole also hides what the console was told to, and a known key beside an address is hidden', () => {
  const key = 'made-up-KEY-of-another-job';
  hideOnConsole(key);
  assert.equal(hideForConsole(`${key} at ${ADDRESS}`), `*** at ${HIDDEN}`);
  // The details of a result must not lose words to the key of an earlier job.
  assert.equal(hideInAddresses(`${key} at ${ADDRESS}`), `${key} at ${HIDDEN}`);
});
