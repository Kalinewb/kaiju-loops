// The server refuses a whole review for one text over its limit or for too many findings, and the paid verdict is then
// lost. So the runner fits the answer to the limits, without making the judgement better. Boundary value testing at those
// limits. Every password and key here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runReview } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { ReviewResult, ReviewVerdict, RoleInfo } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

const PASSWORD = 'made-up-Q7Z9X3W5V1J8';
const BEFORE = 'https://someone:', AFTER = '@example.com/x.git';
const ADDRESS = `${BEFORE}${PASSWORD}${AFTER}`;
/** A key the job knows. */
const KEY = 'made-up-key-K4H8M2P6T0R3';

const role: RoleInfo = { provider_kind: 'stand-in', model: null, tier: 'standard', effort: 'low' };
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false };

/** The result of a review whose reviewer answered with `verdict`. With `lockFile` it cannot open files and the change is a big lock file. */
async function reviewed(t: TestContext, verdict: ReviewVerdict, lockFile = false) {
  const remote = makeRemote(), base = tempDir('vibmngr-review-limits-');
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const files: Record<string, string> = lockFile ? { 'package-lock.json': 'a line of a lock file\n'.repeat(8000) } : { 'readme.txt': 'A project\n' };
  const head = pushCommit(remote.remote, files, 'A project');
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const adapter: ProviderAdapter = {
    kind: 'stand-in',
    capabilities: { edits: !lockFile, shell: true, structured: true, reportsCost: false, reportsLimits: false },
    models: () => [{ id: 'stand-in-model', tier: 'standard', label: 'Stand-in' }],
    check: async () => ({ ok: true, tech: 'a stand-in', plain: 'A stand-in.' }),
    run: async () => ({ state: 'ok', text: '', structured: verdict, usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0 }),
  };
  const env: JobEnv = {
    home: new RunnerHome(join(base, 'runner')), adapters: registryOf([adapter]), defaultAdapter: null, secrets: {}, hide: [KEY], emit: () => {}, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' },
  };
  const result = await runReview(env, { kind: 'review', project, attempt, task, role, base_sha: remote.seed, head_sha: head, max_seconds: 30, max_usd: null });
  assert.equal(result.outcome, 'ok', result.detail);
  return result;
}


/** The verdict of a review, checked to be one the server takes as it is. */
async function accepted(t: TestContext, verdict: ReviewVerdict, lockFile = false) {
  const before = structuredClone(verdict);
  const result = await reviewed(t, verdict, lockFile);
  assert.deepEqual(verdict, before, 'what the adapter gave is unchanged');
  const parsed = parseResult('review', result);
  assert.ok(parsed.ok, JSON.stringify(parsed).slice(0, 500));
  assert.deepEqual((parsed.value as ReviewResult).verdict, result.verdict);
  return result.verdict!;
}

const finding = (severity: 'blocking' | 'follow_up', text: string, path?: string) => ({ severity, text, ...(path === undefined ? {} : { path }) });
const SENTENCE = 'The reviewer named 350 findings. 200 are kept here, the blocking ones first.';

test('a blocking finding of 6,000 characters is cut, stays blocking and the change does not pass', async (t) => {
  const verdict = await accepted(t, { pass: true, blocking: 1, summary: 'One thing.', findings: [finding('blocking', 'x'.repeat(6000))] });
  assert.equal(verdict.pass, false);
  assert.equal(verdict.blocking, 1);
  assert.equal(verdict.findings[0]!.severity, 'blocking');
  assert.equal(verdict.findings[0]!.text, `${'x'.repeat(3999)}…`);
});

test('a summary of 6,000 characters is cut and a pass stays a pass', async (t) => {
  const verdict = await accepted(t, { pass: true, blocking: 0, summary: 'y'.repeat(6000), findings: [] });
  assert.equal(verdict.pass, true);
  assert.equal(verdict.summary, `${'y'.repeat(3999)}…`);
});

test('a cut leaves no half of a character pair', async (t) => {
  const verdict = await accepted(t, { pass: true, blocking: 0, summary: `${'y'.repeat(3998)}😀${'y'.repeat(10)}`, findings: [] });
  assert.equal(verdict.summary, `${'y'.repeat(3998)}…`);
});

test('a finding whose path has 1,200 characters stays, without the path', async (t) => {
  const verdict = await accepted(t, { pass: true, blocking: 0, summary: '', findings: [finding('follow_up', 'Look.', 'p'.repeat(1200))] });
  assert.deepEqual(verdict.findings, [{ severity: 'follow_up', text: 'Look.' }]);
});

test('of 350 findings 200 are kept, the blocking one first, and the summary says so', async (t) => {
  const findings = Array.from({ length: 350 }, (_, i) => finding(i === 349 ? 'blocking' : 'follow_up', `Finding ${i}`));
  const verdict = await accepted(t, { pass: false, blocking: 1, summary: 'Much to say.', findings });
  assert.deepEqual(verdict.findings, [findings[349], ...findings.slice(0, 199)]);
  assert.equal(verdict.blocking, 1);
  assert.equal(verdict.summary, `${SENTENCE} Much to say.`);
});

test('a long summary stays within the limit behind the sentence about findings left out', async (t) => {
  const findings = Array.from({ length: 350 }, (_, i) => finding('follow_up', `Finding ${i}`));
  const verdict = await accepted(t, { pass: true, blocking: 0, summary: 'y'.repeat(4000), findings });
  assert.equal(verdict.pass, true);
  assert.equal(verdict.summary.length, 4000);
  assert.ok(verdict.summary.startsWith(`${SENTENCE} y`) && verdict.summary.endsWith('…'), verdict.summary.slice(0, 200));
});

test('with the lock files left out, the sentence about findings left out still comes first, within the limit', async (t) => {
  const findings = Array.from({ length: 350 }, (_, i) => finding('follow_up', `Finding ${i}`));
  const verdict = await accepted(t, { pass: true, blocking: 0, summary: 'y'.repeat(4000), findings }, true);
  assert.ok(verdict.summary.startsWith(`${SENTENCE} The lock files were too big to read in full`), verdict.summary.slice(0, 200));
  assert.equal(verdict.summary.length, 4000);
});

test('250 blocking findings are no pass, whatever the reviewer said', async (t) => {
  const findings = Array.from({ length: 250 }, (_, i) => finding('blocking', `Finding ${i}`));
  const verdict = await accepted(t, { pass: true, blocking: 0, summary: '', findings });
  assert.equal(verdict.pass, false);
  assert.equal(verdict.blocking, 200);
  assert.deepEqual(verdict.findings, findings.slice(0, 200));
});

test('exactly 200 findings are all kept, in their order, and nothing is said', async (t) => {
  const findings = Array.from({ length: 200 }, (_, i) => finding(i === 199 ? 'blocking' : 'follow_up', `Finding ${i}`));
  const verdict = await accepted(t, { pass: false, blocking: 1, summary: 'Fine.', findings });
  assert.deepEqual(verdict.findings, findings);
  assert.equal(verdict.summary, 'Fine.');
});

test('a key and a password that lie across the cut leave no piece behind', async (t) => {
  for (const secret of [KEY, ADDRESS]) {
    const part = secret === KEY ? KEY : PASSWORD;
    // The cut falls after the 3,999th character: each start puts it at another place in or beside the secret.
    for (const start of [3999 - secret.length, 3999 - secret.length + 6, 3990, 3998]) {
      const text = `${'.'.repeat(start - 1)} ${secret} ${'.'.repeat(500)}`;
      const verdict = await accepted(t, { pass: true, blocking: 0, summary: text, findings: [finding('follow_up', text)] });
      const shown = JSON.stringify(verdict);
      for (let at = 0; at + 5 <= part.length; at++) assert.ok(!shown.includes(part.slice(at, at + 5)), `a piece is left with the secret at ${start}`);
      assert.ok(verdict.summary.endsWith('…') && verdict.summary.length <= 4000);
      assert.ok(verdict.findings[0]!.text.endsWith('…') && verdict.findings[0]!.text.length <= 4000);
    }
  }
});
