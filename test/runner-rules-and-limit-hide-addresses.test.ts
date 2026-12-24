// What a broken change rule quotes, and what a usage limit says, are stored with the task and shown to the owner. An
// address in either can hold a sign-in, so it is hidden there, and in a quoted line before the cut: after a cut an
// address may have lost its '@' and is no longer recognised. Sensitive data exposure, with boundary value testing: the
// 200th character falls at places across the password. Every password and key here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runBuild, runChecksJob, runReview, runRoleJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { RoleInfo } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const scripted = { skip: process.platform === 'win32' && 'the commands are shell commands' };

/** Its capitals and digits stand nowhere else in the texts built here. It is in no list of texts to hide. */
const PASSWORD = 'made-up-Q7Z9X3W5V1J8';
const BEFORE = 'https://someone:', AFTER = '@example.com/x.git';
const ADDRESS = `${BEFORE}${PASSWORD}${AFTER}`;
const HIDDEN = `${BEFORE}***${AFTER}`;
/** A key the job does know. */
const KEY = 'made-up-KEY-H4K6M2P8R0T3';

/** How many characters of the address stand before the cut: up to the password, its middle, its last character, the '@'. */
const ACROSS = [BEFORE.length, BEFORE.length + 1, BEFORE.length + PASSWORD.length / 2, BEFORE.length + PASSWORD.length - 1, BEFORE.length + PASSWORD.length, BEFORE.length + PASSWORD.length + 1];
/** A line whose address starts `k` characters before its 200th character. `start` and `end` are what stands around it. */
const across200 = (start: string, k: number, end: string, address: string) => `${start}${'.'.repeat(200 - k - start.length)}${address}${end}`;
/** A removed line and one that switches a test off. */
const lostLine = (k: number, address = ADDRESS) => across200('// ', k, ' end', address);
const skipLine = (k: number, address = ADDRESS) => across200("test.skip('", k, "', () => {});", address);

function noPiece(text: string, where: string) {
  for (let at = 0; at + 5 <= PASSWORD.length; at++) assert.ok(!text.includes(PASSWORD.slice(at, at + 5)), `${where}: a piece of the password is left in ${text}`);
}

const role: RoleInfo = { provider_kind: 'stand-in', model: null, tier: 'standard', effort: 'low' };
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false };

/** A remote whose main line holds `files`, a runner's folder and a job whose AI answers with what `answer` holds. */
function world(t: TestContext, files: Record<string, string> = {}) {
  const remote = makeRemote(), base = tempDir('vibmngr-rule-address-');
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const main = pushCommit(remote.remote, { 'readme.txt': 'A project\n', ...files }, 'A project');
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
  return { main, home, project, env, answer, log: () => log };
}

/** A tests job on a change that replaces the lines of each file in `before` with those in `after`. */
async function refused(t: TestContext, before: Record<string, string[]>, after: Record<string, string[]>) {
  const text = (lines: string[]) => `${lines.join('\n')}\n`;
  const w = world(t, Object.fromEntries(Object.entries(before).map(([path, lines]) => [path, text(lines)])));
  const wt = await createWorktree(w.home, w.project, 'N-1', 1);
  for (const [path, lines] of Object.entries(after)) writeFileSync(join(wt.dir, path), text(lines));
  sh(wt.dir, 'commit', '-q', '-a', '-m', 'The attempt');
  const result = await runChecksJob(w.env, {
    kind: 'checks', project: w.project, attempt, task: { ...task, checks: [{ cmd: 'true', expect: 'exit0' }] },
    base_sha: w.main, head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  assert.equal(result.outcome, 'blocked');
  return { blocks: result.blocks!, log: w.log() };
}

/** One file for each place of the cut, so that every line is quoted: a reason quotes no more than eight. */
const files = (lines: (k: number) => string[]) => Object.fromEntries(ACROSS.map((k, i) => [`test/f${i}.test.ts`, lines(k)]));

/** Each reason holds its line with the password hidden before the cut, and neither it nor the job log any piece of it. */
function quotesHidden(r: Awaited<ReturnType<typeof refused>>, rule: string, word: 'lost' | 'added', line: (k: number) => string) {
  const found = r.blocks.filter((b) => b.rule === rule);
  assert.equal(found.length, ACROSS.length);
  for (const [i, k] of ACROSS.entries()) {
    const where = `${k} characters of the address before the cut`;
    const quoted = line(k).replace(PASSWORD, '***').slice(0, 200);
    assert.ok(found[i]!.tech.endsWith(`\n  ${word}: ${quoted}`), `${where}: ${found[i]!.tech}`);
    noPiece(found[i]!.tech, where);
    // The host is named whenever it stands before the cut.
    if (line(k).replace(PASSWORD, '***').indexOf('@example.com') + '@example.com'.length <= 200) assert.ok(found[i]!.tech.includes('@example.com'), where);
  }
  assert.ok(found.some((b) => b.tech.includes('@example.com')));
  noPiece(r.log, 'job log');
}

test('a removed line of a test file is quoted without the password, wherever the cut falls', scripted, async (t) => {
  const r = await refused(t, files((k) => [lostLine(k)]), files(() => ['// gone']));
  quotesHidden(r, 'test_lines_removed', 'lost', lostLine);
});

test('an added line that switches a test off is quoted without the password, wherever the cut falls', scripted, async (t) => {
  const r = await refused(t, files(() => ['// a test']), files((k) => ['// a test', skipLine(k)]));
  quotesHidden(r, 'test_switched_off', 'added', skipLine);
});

test('the same rules are broken with and without an address in the line', scripted, async (t) => {
  const rules = async (address: string) => (await refused(t,
    { 'test/a.test.ts': [lostLine(100, address)] },
    { 'test/a.test.ts': [skipLine(100, address)] },
  )).blocks.map((b) => [b.rule, b.path]);
  const withAddress = await rules(ADDRESS);
  assert.deepEqual(withAddress, [['test_lines_removed', 'test/a.test.ts'], ['test_switched_off', 'test/a.test.ts']]);
  assert.deepEqual(await rules('x'.repeat(ADDRESS.length)), withAddress);
});

test('a known key beside an address in a quoted line is hidden too', scripted, async (t) => {
  const r = await refused(t, { 'test/a.test.ts': [`// ${ADDRESS} ${KEY}`] }, { 'test/a.test.ts': ['// gone'] });
  assert.ok(r.blocks[0]!.tech.endsWith(`\n  lost: // ${HIDDEN} ***`), r.blocks[0]!.tech);
});

const RESETS = 1_800_000_000_000;

/** What a build, a review and a role job give when the AI stops at a usage limit that says `tech`. */
async function limited(t: TestContext, tech: string) {
  const w = world(t);
  const wt = await createWorktree(w.home, w.project, 'N-1', 1);
  mkdirSync(wt.dir, { recursive: true });
  writeFileSync(join(wt.dir, 'built.txt'), 'built\n');
  sh(wt.dir, 'add', '-A');
  sh(wt.dir, 'commit', '-q', '-m', 'The attempt');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  w.answer.now = { state: 'limit', limit: { window: 'five_hour', resetsAt: RESETS, tech } };
  const project = w.project;
  // The review first: a build of the same attempt makes its files anew.
  const review = await runReview(w.env, { kind: 'review', project, attempt, task, role, base_sha: w.main, head_sha: head, max_seconds: 30, max_usd: null });
  const roleJob = await runRoleJob(w.env, {
    kind: 'role', role_name: 'start', person_id: null, provider_id: 'pr1', project, prompt: 'Ask.', schema: {}, role, max_seconds: 30, max_usd: null, talk: { idea: 'An app', answered: [] },
  });
  const build = await runBuild(w.env, { kind: 'build', project, attempt, task, role, last_failure: null, max_seconds: 30, max_usd: null });
  return Object.entries({ review, 'role job': roleJob, build });
}

/** Each of the three jobs gives `said` as its detail and as the limit's text, with the window and the reset time. */
async function limitSays(t: TestContext, tech: string, said: string) {
  for (const [job, r] of await limited(t, tech)) {
    assert.equal(r.outcome, 'limit', job);
    assert.equal(r.detail, said, job);
    assert.deepEqual(r.limit, { window: 'five_hour', resets_at: RESETS, tech: said }, job);
  }
}

test('a usage limit of a build, a review and a role job hides the password of a quoted address and a known key', async (t) => {
  await limitSays(t, `limit reached at '${ADDRESS}' with ${KEY}`, `limit reached at '${HIDDEN}' with ***`);
});

test('a usage limit without an address arrives word for word, also a long one', async (t) => {
  await limitSays(t, 'You have reached your limit: it resets at 10:30.', 'You have reached your limit: it resets at 10:30.');
  const long = 'limit reached. '.repeat(200);
  assert.equal(long.length, 3000);
  await limitSays(t, long, long);
});
