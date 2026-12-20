// A review reads the whole change or does not pass it. The remote is a temporary bare one and the provider is the fake one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome, ensureWorktree } from '../runner/git.ts';
import { runReview } from '../runner/jobs.ts';
import { gitEnv } from '../runner/process.ts';
import type { ReviewPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const MAX_DIFF = 120_000;
const project = (repo: string) => ({ id: 'p1', key: 'N', name: 'Project', repo_url: repo, main_branch: 'main' });

function setup(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-review-diff-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const prompts: string[] = [];
  const spy: ProviderAdapter = { ...fakeAdapter, run: (r) => { prompts.push(r.prompt); return fakeAdapter.run(r); } };
  const home = new RunnerHome(root);
  const events: unknown[] = [];
  const env = { home, adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: (e: unknown) => { events.push(e); }, log: () => {}, signal: new AbortController().signal, now: Date.now };
  const payload = (head: string): ReviewPayload => ({
    kind: 'review', project: project(remote.remote), attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1/1' },
    task: { id: 'N-1', title: 'Add files', body: 'Add them.', hint: null, checks: [], files: [], allow_test_edits: false },
    role: { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' }, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null,
  });
  return { remote, home, prompts, events, run: (head: string) => runReview(env as never, payload(head)), env, payload };
}

/** A line of text that is hard to compress and easy to count: about `size` characters of diff. */
const filler = (size: number) => 'x'.repeat(98).concat('\n').repeat(Math.ceil(size / 99));

function assertTooBig(res: Awaited<ReturnType<typeof runReview>>) {
  assert.equal(res.outcome, 'ok');
  assert.equal(res.verdict?.pass, false);
  assert.equal(res.verdict?.blocking, 1);
  assert.equal(res.verdict?.findings.length, 1);
  assert.equal(res.verdict?.findings[0]?.severity, 'blocking');
  assert.match(res.verdict!.findings[0]!.text, /too big|smaller/i);
  assert.match(res.verdict!.findings[0]!.text, /KB/);
  assert.match(res.verdict!.summary, /too big for the reviewer to read in full/);
  assert.doesNotMatch(res.verdict!.summary, /[\\/]|git|\.ts/);
}

test('a change over 256 KB, with its first file early in the diff, does not pass and the model is never run', async (t) => {
  const s = setup(t);
  const head = pushCommit(s.remote.remote, { 'a-first.txt': 'first\n', 'b-big.txt': filler(300_000), 'c-last.txt': 'last\n' }, 'Big change');
  const res = await s.run(head);
  assertTooBig(res);
  assert.deepEqual(s.prompts, []);
  assert.deepEqual(s.events, [], 'no model run is recorded');
});

test('a diff just over the limit does not pass', async (t) => {
  const s = setup(t);
  const head = pushCommit(s.remote.remote, { 'a-first.txt': filler(MAX_DIFF + 500) }, 'Just over');
  const res = await s.run(head);
  assertTooBig(res);
  assert.deepEqual(s.prompts, []);
});

test('a diff under the limit reaches the model whole, first and last file both in the prompt', async (t) => {
  const s = setup(t);
  const head = pushCommit(s.remote.remote, { 'a-first.txt': 'first-marker\n', 'b-mid.txt': filler(90_000), 'z-last.txt': 'last-marker\n' }, 'Under');
  const res = await s.run(head);
  assert.equal(res.outcome, 'ok', res.detail);
  assert.equal(res.verdict?.pass, true);
  assert.equal(s.prompts.length, 1);
  assert.match(s.prompts[0]!, /first-marker/);
  assert.match(s.prompts[0]!, /last-marker/);
  assert.doesNotMatch(s.prompts[0]!, /the diff is longer/);
});

test('every git call of the runner reads commits as they are pushed: replace refs are ignored', async (t) => {
  assert.equal(gitEnv().GIT_NO_REPLACE_OBJECTS, '1');
  assert.equal(gitEnv({ GIT_NO_REPLACE_OBJECTS: '0' }).GIT_NO_REPLACE_OBJECTS, '1');
  const s = setup(t);
  const head = pushCommit(s.remote.remote, { 'real-change.txt': 'the real change\n' }, 'Real');
  const wt = await ensureWorktree(s.home, project(s.remote.remote), 'N-1', 1, head);
  // a replace ref that makes the built commit look like the one before it
  sh(wt.dir, 'replace', head, s.remote.seed);
  assert.ok(sh(wt.dir, 'for-each-ref', 'refs/replace'), 'the replace ref exists');
  const res = await s.run(head);
  assert.equal(res.outcome, 'ok', res.detail);
  assert.equal(s.prompts.length, 1);
  assert.match(s.prompts[0]!, /real-change\.txt/);
  assert.match(s.prompts[0]!, /the real change/);
});
