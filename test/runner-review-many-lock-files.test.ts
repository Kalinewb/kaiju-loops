// The places listed for all lock files of one review share one size limit. The remote is a temporary bare one and the
// provider is the fake one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { LOCK_PLACES_TEXT_MAX, runReview } from '../runner/jobs.ts';
import type { ReviewPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

const SENTENCE = 'The lock files were too big to read in full, so only the places they get packages from were checked.';
const CUT = 'Not all places were listed, because there were too many.';

async function review(t: { after(fn: () => void): void }, files: Record<string, string>) {
  const remote = makeRemote(); const root = tempDir('vibmngr-many-locks-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  let prompt = '';
  const spy: ProviderAdapter = {
    ...fakeAdapter, capabilities: { ...fakeAdapter.capabilities, edits: false, shell: false },
    run: async (r) => {
      prompt = r.prompt;
      return { ...await fakeAdapter.run(r), structured: { pass: true, summary: 'Fine.', findings: [] } };
    },
  };
  const env = { home: new RunnerHome(root), adapters: registryOf([spy]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: new AbortController().signal, now: Date.now };
  const head = pushCommit(remote.remote, files, 'Add packages');
  const payload: ReviewPayload = {
    kind: 'review', project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' }, attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1/1' },
    task: { id: 'N-1', title: 'Add packages', body: 'Add them.', hint: null, checks: [], files: [], allow_test_edits: false },
    role: { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' }, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null,
  };
  const res = await runReview(env as never, payload);
  assert.equal(res.outcome, 'ok', res.detail);
  return { prompt, summary: res.verdict!.summary };
}

/** A line naming its own host, `length` characters long. */
const address = (file: string, i: number, length: number) => `"https://${file}-h${i}.example.invalid/${'x'.repeat(length)}`.slice(0, length - 1) + '"';
/** A lock file with `count` places, padded to make the change too big to show. */
const lock = (file: string, count: number, length = 180) => `${Array.from({ length: count }, (_, i) => address(file, i, length)).join('\n')}\n${'padding\n'.repeat(16_000)}`;

/** What the prompt says about each lock file: its place lines, and how many it says are not listed. */
function sections(prompt: string) {
  const found = new Map<string, { places: string[]; more: number }>();
  let now: { places: string[]; more: number } | undefined;
  for (const line of prompt.slice(0, prompt.indexOf('```diff')).split('\n')) {
    const heading = /^- (.+): \d+ lines added, \d+ removed$/.exec(line);
    const more = /^ {2}- (\d+) more place\(s\) are not listed\.$/.exec(line);
    if (heading) found.set(heading[1]!, now = { places: [], more: 0 });
    else if (more) now!.more = Number(more[1]);
    else if (line.startsWith('  - ')) now!.places.push(line);
  }
  return found;
}
const size = (found: ReturnType<typeof sections>) => [...found.values()].flatMap((f) => f.places).reduce((sum, l) => sum + l.length + 1, 0);
/** Each listed line is whole, and they are the first places of the file in its order. */
function assertWhole(places: string[], file: string, length = 180) {
  places.forEach((line, i) => {
    const first = address(file, i, length);
    assert.equal(line, `  - "https://${file}-h${i}.example.invalid", named by 1 line(s), the first: ${JSON.stringify(first)}`);
  });
}

test('many lock files of many long places stay within one limit, each named with a true count', async (t) => {
  const names = Array.from({ length: 30 }, (_, i) => `p${String(i).padStart(2, '0')}`);
  const counts = names.map((_, i) => (i % 2 ? 60 : 25));
  const { prompt, summary } = await review(t, Object.fromEntries(names.map((n, i) => [`${n}/package-lock.json`, lock(n, counts[i]!)])));
  const found = sections(prompt);
  assert.deepEqual([...found.keys()], names.map((n) => `${n}/package-lock.json`));
  assert.ok(size(found) <= LOCK_PLACES_TEXT_MAX, String(size(found)));
  assert.ok(size(found) > LOCK_PLACES_TEXT_MAX - 500, 'the room is used');
  names.forEach((n, i) => {
    const own = found.get(`${n}/package-lock.json`)!;
    assert.ok(own.places.length >= 1, n);
    assert.equal(own.places.length + own.more, counts[i], n);
    assertWhole(own.places, n);
  });
  assert.equal(summary, `${SENTENCE} ${CUT} Fine.`);
});

test('a small file next to a huge one still gets all its places', async (t) => {
  // Longer lines than usual, so that the 40 places of the first file alone would not fit.
  const { prompt, summary } = await review(t, {
    'a/package-lock.json': lock('a', 60, 200), 'b/package-lock.json': lock('b', 60, 200), 'c/package-lock.json': lock('c', 60, 200), 'z/package-lock.json': lock('z', 3, 200),
  });
  const found = sections(prompt);
  const small = found.get('z/package-lock.json')!;
  assert.equal(small.places.length, 3);
  assert.equal(small.more, 0);
  assertWhole(small.places, 'z', 200);
  for (const n of ['a', 'b', 'c']) {
    const own = found.get(`${n}/package-lock.json`)!;
    assert.equal(own.places.length + own.more, 60, n);
    assert.ok(own.places.length > 3, n);
  }
  assert.ok(size(found) <= LOCK_PLACES_TEXT_MAX);
  assert.equal(summary, `${SENTENCE} ${CUT} Fine.`);
});

test('the summary is as before when only the limit for one file left places out', async (t) => {
  const { prompt, summary } = await review(t, { 'package-lock.json': lock('a', 60), 'web/package-lock.json': lock('b', 2) });
  const found = sections(prompt);
  assert.equal(found.get('package-lock.json')!.places.length, 40);
  assert.equal(found.get('package-lock.json')!.more, 20);
  assert.equal(found.get('web/package-lock.json')!.places.length, 2);
  assert.equal(summary, `${SENTENCE} Fine.`);
});
