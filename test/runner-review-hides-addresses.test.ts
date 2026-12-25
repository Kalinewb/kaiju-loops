// A reviewer quotes changed lines, so what it finds and its summary can hold an address with a password. It is hidden
// before the result leaves runReview. Sensitive data exposure, with boundary value testing at the server's limits. The
// known keys stay for hideResult, which hides them when the report is sent. Every password and key here is made up.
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
import type { ReviewVerdict, RoleInfo } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

const PASSWORD = 'made-up-Q7Z9X3W5V1J8';
const BEFORE = 'https://someone:', AFTER = '@example.com/x.git';
const ADDRESS = `${BEFORE}${PASSWORD}${AFTER}`;
const HIDDEN = `${BEFORE}***${AFTER}`;
/** A short key the job knows: it stays readable in a path until the report is sent. */
const KEY = 'auth';

const role: RoleInfo = { provider_kind: 'stand-in', model: null, tier: 'standard', effort: 'low' };
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [], files: [], allow_test_edits: false };

/** The result of a review whose reviewer answered with `verdict`. */
async function reviewed(t: TestContext, verdict: ReviewVerdict) {
  const remote = makeRemote(), base = tempDir('vibmngr-review-address-');
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const head = pushCommit(remote.remote, { 'readme.txt': 'A project\n' }, 'A project');
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const adapter: ProviderAdapter = {
    kind: 'stand-in',
    capabilities: { edits: true, shell: true, structured: true, reportsCost: false, reportsLimits: false },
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

function noPiece(value: unknown) {
  const text = JSON.stringify(value);
  for (let at = 0; at + 5 <= PASSWORD.length; at++) assert.ok(!text.includes(PASSWORD.slice(at, at + 5)), `a piece of the password is left in ${text}`);
}

test('findings, their paths and the summary come back without the password, with the same judgement', async (t) => {
  const given: ReviewVerdict = {
    pass: false, blocking: 1, summary: `It adds ${ADDRESS} to the settings.`,
    findings: [
      { severity: 'blocking', text: `The line 'url = "${ADDRESS}"' puts a password in the code.`, path: `notes/${ADDRESS}` },
      { severity: 'follow_up', text: `Also move ${ADDRESS} to the settings.` },
    ],
  };
  const before = structuredClone(given);
  const result = await reviewed(t, given);
  assert.deepEqual(result.verdict, {
    pass: false, blocking: 1, summary: `It adds ${HIDDEN} to the settings.`,
    findings: [
      { severity: 'blocking', text: `The line 'url = "${HIDDEN}"' puts a password in the code.`, path: `notes/${HIDDEN}` },
      { severity: 'follow_up', text: `Also move ${HIDDEN} to the settings.` },
    ],
  });
  noPiece(result);
  assert.deepEqual(given, before, 'what the adapter gave is unchanged');
});

test('a pass stays a pass, and texts without an address and a short key in a path stay word for word', async (t) => {
  const given: ReviewVerdict = {
    pass: true, blocking: 0, summary: "Uses npm:react@18.2.0 from git@example.com:org/project.git.",
    findings: [
      { severity: 'follow_up', text: 'Pin npm:react@18.2.0.', path: 'src/@scope/a.ts' },
      { severity: 'follow_up', text: 'Cloned from git@example.com:org/project.git.', path: `${KEY}/login.ts` },
    ],
  };
  const result = await reviewed(t, given);
  assert.deepEqual(result.verdict, given);
});

test('a text over the limit of the server is cut and accepted, and a path over it is left out', async (t) => {
  /** A text of `length` characters that ends in an address with this password. */
  const long = (length: number, password: string) => {
    const end = ` ${BEFORE}${password}${AFTER}`;
    return '.'.repeat(length - end.length) + end;
  };
  const accepted = (result: unknown) => parseResult('review', result).ok;
  for (const password of ['q', 'qz', PASSWORD]) {
    for (const [length, within] of [[4000, true], [4001, true]] as const) {
      const inText = await reviewed(t, { pass: true, blocking: 0, summary: '', findings: [{ severity: 'follow_up', text: long(length, password) }] });
      assert.equal(accepted(inText), within, `a text of ${length} with a password of ${password.length}`);
      const inSummary = await reviewed(t, { pass: true, blocking: 0, summary: long(length, password), findings: [] });
      assert.equal(accepted(inSummary), within, `a summary of ${length} with a password of ${password.length}`);
      noPiece([inText, inSummary]);
    }
    for (const [length, within] of [[1000, true], [1001, true]] as const) {
      const inPath = await reviewed(t, { pass: true, blocking: 0, summary: '', findings: [{ severity: 'follow_up', text: 'Look.', path: long(length, password) }] });
      assert.equal(accepted(inPath), within, `a path of ${length} with a password of ${password.length}`);
      assert.equal('path' in inPath.verdict!.findings[0]!, length === 1000, `a path of ${length} with a password of ${password.length}`);
    }
  }
});
