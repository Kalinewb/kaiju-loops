// A lock file that makes a change too big is left out of the review and named instead. The remote is a temporary bare one and
// the provider is the fake one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runReview } from '../runner/jobs.ts';
import { isLockFile, isPackageFile } from '../shared/package-files.ts';
import type { ReviewPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

function setup(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-review-lock-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const prompts: string[] = [];
  const logs: string[] = [];
  const spy: ProviderAdapter = { ...fakeAdapter, run: (r) => { prompts.push(r.prompt); return fakeAdapter.run(r); } };
  const env = { home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: (text: string) => { logs.push(text); }, signal: new AbortController().signal, now: Date.now };
  const run = (head: string, base = remote.seed) => {
    const payload: ReviewPayload = {
      kind: 'review', project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' }, attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1/1' },
      task: { id: 'N-1', title: 'Add a package', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false },
      role: { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' }, base_sha: base, head_sha: head, max_seconds: 30, max_usd: null,
    };
    return runReview(env as never, payload);
  };
  return { remote, prompts, logs, run };
}

/** About `size` characters of lines, each holding `mark`, and how many lines that is. */
const lines = (size: number, mark: string) => `${mark} ${'x'.repeat(98 - mark.length - 1)}\n`.repeat(Math.ceil(size / 99));
const count = (size: number) => Math.ceil(size / 99);

async function passes(s: ReturnType<typeof setup>, head: string, base?: string): Promise<string> {
  const res = await s.run(head, base);
  assert.equal(res.outcome, 'ok', res.detail);
  assert.equal(res.verdict?.pass, true, res.verdict?.summary);
  assert.equal(s.prompts.length, 1);
  return s.prompts[0]!;
}

test('a small code change with a big lock file is reviewed: the code whole, the lock file only named', async (t) => {
  const s = setup(t);
  const head = pushCommit(s.remote.remote, { 'src/app.js': 'code-first\ncode-last\n', 'package-lock.json': lines(300_000, 'lock-text') }, 'Add a package');
  const prompt = await passes(s, head);
  assert.match(prompt, /\+code-first\n\+code-last/);
  assert.ok(prompt.includes(`- package-lock.json: ${count(300_000)} lines added, 0 removed`), 'the path and counts');
  assert.ok(prompt.indexOf('- package-lock.json:') < prompt.indexOf('```diff'), 'said before the diff');
  assert.match(prompt, /not shown below, because of their size/);
  assert.match(prompt, /can be read there/);
  assert.match(prompt, /reason to alter them.*no unexpected source of packages/);
  assert.doesNotMatch(prompt, /lock-text/);
  assert.match(s.logs.join(''), /left out.*package-lock\.json/);
});

test('two lock files in different folders are both named, and a binary one says so', async (t) => {
  const s = setup(t);
  const head = pushCommit(s.remote.remote, { 'web/yarn.lock': lines(200_000, 'web-lock'), 'api/Cargo.lock': lines(1000, 'api-lock'), 'app/bun.lockb': 'a\0b' }, 'Locks');
  const prompt = await passes(s, head);
  assert.ok(prompt.includes(`- web/yarn.lock: ${count(200_000)} lines added, 0 removed`));
  assert.ok(prompt.includes(`- api/Cargo.lock: ${count(1000)} lines added, 0 removed`));
  assert.ok(prompt.includes('- app/bun.lockb: binary'));
  assert.doesNotMatch(prompt, /web-lock|api-lock/);
  for (const name of ['web/yarn.lock', 'api/Cargo.lock', 'app/bun.lockb']) assert.ok(s.logs.join('').includes(name), name);
});

test('a change within the limit shows its lock file in full and says nothing about files left out', async (t) => {
  const s = setup(t);
  const head = pushCommit(s.remote.remote, { 'package-lock.json': 'lock-marker\n', 'a.js': 'code\n' }, 'Small');
  const prompt = await passes(s, head);
  assert.match(prompt, /\+lock-marker/);
  assert.doesNotMatch(prompt, /not shown below|generated lock files/);
  assert.doesNotMatch(s.logs.join(''), /left out/);
});

async function refused(s: ReturnType<typeof setup>, head: string) {
  const res = await s.run(head);
  assert.equal(res.verdict?.pass, false);
  assert.match(res.verdict!.summary, /too big for the reviewer to read in full/);
  assert.match(res.verdict!.findings[0]!.text, /KB of differences/);
  assert.deepEqual(s.prompts, [], 'the model is never run');
}

test('a big ordinary file beside a big lock file is still refused', async (t) => {
  const s = setup(t);
  await refused(s, pushCommit(s.remote.remote, { 'data.txt': lines(200_000, 'data'), 'yarn.lock': lines(200_000, 'lock') }, 'Both big'));
});

for (const name of ['package-lock.json.txt', 'my-yarn.lock']) {
  test(`a big file called ${name} is not left out`, async (t) => {
    const s = setup(t);
    await refused(s, pushCommit(s.remote.remote, { [name]: lines(200_000, 'data') }, 'Not a lock file'));
  });
}

for (const [folder, beside] of [['a*', 'ab'], ['a[b]', 'ab'], ['my app', 'my']] as const) {
  test(`a lock file in the folder "${folder}" is left out alone`, async (t) => {
    const s = setup(t);
    const head = pushCommit(s.remote.remote, { [`${folder}/yarn.lock`]: lines(200_000, 'lock-text'), [`${beside}/yarn.lock.txt`]: 'beside-marker\n' }, 'Odd folder');
    const prompt = await passes(s, head);
    assert.ok(prompt.includes(`- ${folder}/yarn.lock: ${count(200_000)} lines added, 0 removed`));
    assert.match(prompt, /\+beside-marker/);
    assert.doesNotMatch(prompt, /lock-text/);
  });
}

test('a lock file that became a folder does not hide what is now inside it', async (t) => {
  const s = setup(t);
  const base = pushCommit(s.remote.remote, { 'yarn.lock': 'old\n' }, 'A lock file');
  const work = tempDir('vibmngr-work-');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  sh(work, 'clone', '-q', s.remote.remote, '.');
  sh(work, 'rm', '-q', 'yarn.lock');
  mkdirSync(join(work, 'yarn.lock'));
  writeFileSync(join(work, 'yarn.lock', 'code.js'), 'inside-marker\n');
  writeFileSync(join(work, 'package-lock.json'), lines(200_000, 'lock-text'));
  sh(work, 'add', '-A');
  sh(work, 'commit', '-q', '-m', 'A folder');
  sh(work, 'push', '-q', 'origin', 'HEAD:main');
  const prompt = await passes(s, sh(work, 'rev-parse', 'HEAD'), base);
  assert.match(prompt, /\+inside-marker/);
  assert.doesNotMatch(prompt, /lock-text/);
});

test('every lock file name is known in any folder, and is a package file too', () => {
  const names = [
    'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock',
    'Cargo.lock', 'go.sum', 'go.work.sum', 'Gemfile.lock', 'composer.lock', 'mix.lock', 'pubspec.lock', 'Package.resolved', 'gradle.lockfile', 'packages.lock.json',
  ];
  for (const name of names) for (const path of [name, `a/b c/${name}`]) {
    assert.equal(isLockFile(path), true, path);
    assert.equal(isPackageFile(path), true, path);
  }
  for (const path of ['package.json', 'Cargo.toml', 'my-yarn.lock', 'package-lock.json.txt', 'yarn.lock/code.js']) assert.equal(isLockFile(path), false, path);
});
