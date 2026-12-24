// The lines of go.sum and go.work.sum name a host without a scheme. The remote is a temporary bare one and the provider
// is the fake one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runReview } from '../runner/jobs.ts';
import { lockSources } from '../shared/lock-sources.ts';
import type { ReviewPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

const SUM = 'h1:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWG3hSuFU=';
const line = (path: string, version = 'v1.2.3') => `${path} ${version} ${SUM}`;
const usual = (n: number) => Array.from({ length: n }, (_, i) => line(`github.com/some/module${i}`));
const strange = [line('example.invalid/some/module'), line('example.invalid/some/module', 'v1.2.3/go.mod')];
const names = (added: string[]) => lockSources(added).places.map((p) => [p.place, p.lines]);

test('the rare host comes first, with its two lines and its first line', () => {
  const { places, leftOut } = lockSources([...usual(30), ...strange]);
  assert.equal(places.length, 2);
  assert.deepEqual(places[0], { place: 'go module at example.invalid', lines: 2, first: strange[0]!.slice(0, 200) });
  assert.deepEqual([places[1]!.place, places[1]!.lines], ['go module at github.com/some', 30]);
  assert.equal(leftOut, 0);
});

test('capital letters give the same place, and a path with only a host counts', () => {
  assert.deepEqual(names([line('Example.INVALID/a'), line('example.invalid')]), [['go module at example.invalid', 2]]);
});

test('every form of version is read, and a line that ends with a carriage return', () => {
  const versions = ['v0.0.0-20200101000000-abcdef123456', 'v2.0.0+incompatible', 'v1.0.0-rc.1', 'v1.0.0-rc.1/go.mod'];
  assert.deepEqual(names([...versions.map((v) => line('example.invalid/a', v)), `${line('example.invalid/b')}\r`]), [['go module at example.invalid', 5]]);
});

test('lines of other forms name no Go module, and give what they gave before', () => {
  assert.deepEqual(names([
    '      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",',
    '      "integrity": "sha512-abc=="',
    '  resolved "https://registry.yarnpkg.com/a/-/a-1.0.0.tgz#abc"',
    '  version "1.0.0"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    'checksum = "abc"',
    '  remote: git@example.invalid:a/b.git',
    '    rake (13.0.1)',
    '',
    'example.invalid/a v1.0.0 h2:abc',
    `${line('example.invalid/a')} more`,
    `  ${line('example.invalid/a')}`,
    line('example.invalid/a', '1.0.0'),
    line('made-up-token@example.invalid/a'),
  ]).sort(), [
    ['git@example.invalid:', 1], ['https://registry.npmjs.org', 1], ['https://registry.yarnpkg.com', 1], ['registry+https://github.com', 1],
  ]);
});

test('60 different hosts give 40 places, and 20 are left out', () => {
  const { places, leftOut } = lockSources(Array.from({ length: 60 }, (_, i) => line(`h${i}.example.invalid/a`)));
  assert.equal(places.length, 40);
  assert.equal(leftOut, 20);
});

test('a very long line is judged fast', () => {
  const long = 'a'.repeat(500_000);
  const start = performance.now();
  const { places } = lockSources([line(`example.invalid/${long}`), long, `${long} v${long} h1:${long} x`, ' v'.repeat(250_000), `a/${'/'.repeat(500_000)}`]);
  assert.ok(performance.now() - start < 500);
  assert.deepEqual(places.map((p) => [p.place, p.first.length]), [['go module at example.invalid', 200]]);
});

test('a reviewer that cannot open files is told the strange host of a big go.sum first', async (t) => {
  const remote = makeRemote(); const root = tempDir('vibmngr-lock-sources-go-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const prompts: string[] = [];
  const spy: ProviderAdapter = {
    ...fakeAdapter, capabilities: { ...fakeAdapter.capabilities, edits: false, shell: false },
    run: (r) => { prompts.push(r.prompt); return fakeAdapter.run(r); },
  };
  const env = { home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now };
  const head = pushCommit(remote.remote, { 'go.sum': `${[...usual(3000), ...strange].join('\n')}\n` }, 'Add a module');
  const payload: ReviewPayload = {
    kind: 'review', project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' }, attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1/1' },
    task: { id: 'N-1', title: 'Add a module', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false },
    role: { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' }, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null,
  };
  const res = await runReview(env as never, payload);
  assert.equal(res.outcome, 'ok', res.detail);
  const [first, second, ...rest] = prompts[0]!.split('\n').filter((l) => l.startsWith('  - '));
  assert.equal(rest.length, 0);
  assert.ok(first!.startsWith('  - "go module at example.invalid", named by 2 line(s), the first: '), first);
  assert.ok(second!.startsWith('  - "go module at github.com/some", named by 3000 line(s)'), second);
  assert.doesNotMatch(prompts[0]!, /No address was found/);
});
