// A role answers as data, and an AI can quote an address with a sign-in in any text of it. The server stores the answer and
// the screens show it, so the sign-in is hidden before the job reports it. Everything else of the answer stays as it was,
// so that the commands, paths, ids and fixed words in it keep working. Every password here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome } from '../runner/git.ts';
import { runRoleJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { RoleInfo } from '../shared/runner-api.ts';
import { makeRemote, tempDir } from './helpers/git.ts';

const PASSWORD = 'made-up-R8T2V6B4N9D3';
const ADDRESS = `https://someone:${PASSWORD}@example.com/team/x.git`;
const HIDDEN = 'https://someone:***@example.com/team/x.git';

/** A lead's answer with `address` at the top, in a list and deep inside, beside values that must not change. */
const answerWith = (address: string) => ({
  summary: `The code is at ${address}, so clone that first.`,
  notes: [address, `Then push to '${address}'.`, ['a list in a list', address]],
  nested: { deeper: { deepest: [{ where: `See ${address}` }] } },
  updates: [{ id: 'N-12', priority: 'high', deps: ['N-3'], reason: 'It comes first.' }],
  values: { whole: 3, part: -0.5, zero: 0, yes: true, no: false, nothing: null, empty: '', list: [], object: {} },
  texts: {
    cmd: 'node --test "test/a b.test.ts" && echo \'done\' > out.log',
    path: 'runner/adapters/fake.ts',
    id: 'N-12',
    expect: 'exit0',
    address: 'https://example.com/team/x.git?page=2#top',
    short: 'git@example.com:team/x.git',
    mail: 'Write to someone@example.com: it is urgent.',
    lines: 'first line\n\tsecond "line" \\ with a backslash, and ümlaut',
  },
});

/** The schema by which the practice provider knows which role it plays, and the key of the script that answers it. */
const ROLES = [
  { role_name: 'lead', key: 'lead', property: 'updates' },
  { role_name: 'pm', key: 'triage', property: 'decision' },
  { role_name: 'look', key: 'look', property: 'findings_found' },
  { role_name: 'read', key: 'read', property: 'how_to_test' },
  { role_name: 'start', key: 'start', property: 'questions' },
] as const;

const role: RoleInfo = { provider_kind: 'fake', model: null, tier: 'standard', effort: 'low' };

/** A remote, a runner's folder and a role job run by the practice provider, which answers with `answer`. */
function world(t: TestContext) {
  const remote = makeRemote(), base = tempDir('vibmngr-answer-');
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  /** What the provider itself answered with, to see that it is left as it was. */
  const given: { answer?: unknown } = {};
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    run: async (r) => {
      const res = await fakeAdapter.run(r);
      given.answer = res.structured;
      return res;
    },
  };
  const env: JobEnv = {
    home: new RunnerHome(join(base, 'runner')), adapters: registryOf([adapter]), defaultAdapter: null, secrets: {}, hide: [], emit: () => {}, log: () => {},
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' },
  };
  const ask = (which: (typeof ROLES)[number], answer: object) => {
    const properties = which.role_name === 'start' ? { questions: {}, summary: {} } : { [which.property]: {} };
    const common = {
      kind: 'role' as const, project, prompt: `Answer.\nFAKE-SCRIPT: ${JSON.stringify({ [which.key]: answer })}`,
      schema: { type: 'object', properties }, role, max_seconds: 30, max_usd: null,
    };
    switch (which.role_name) {
      case 'lead': return runRoleJob(env, { ...common, role_name: 'lead', person_id: null });
      case 'pm': return runRoleJob(env, { ...common, role_name: 'pm', person_id: null, task: { id: 'N-1', title: 'Add a thing' } });
      case 'look': return runRoleJob(env, { ...common, role_name: 'look', person_id: 'h1', files: [] });
      case 'read': return runRoleJob(env, { ...common, role_name: 'read', person_id: null, provider_id: 'pr1' });
      case 'start': return runRoleJob(env, { ...common, role_name: 'start', person_id: null, provider_id: 'pr1', talk: { idea: 'An app', answered: [] } });
    }
  };
  return { ask, given };
}

/** The answer a role's script needs, so that the practice provider takes it as the answer itself. */
const answerFor = (which: (typeof ROLES)[number], address: string) =>
  ({ ...answerWith(address), [which.property]: which.role_name === 'lead' ? answerWith(address).updates : [] });

test('every role job hides the password of an address at any depth of its answer and changes nothing else', async (t) => {
  const w = world(t);
  for (const which of ROLES) {
    const result = await w.ask(which, answerFor(which, ADDRESS));
    assert.equal(result.outcome, 'ok', `${which.role_name}: ${result.detail}`);
    // As one JSON text, so that the order of the fields counts too.
    assert.equal(JSON.stringify(result.answer), JSON.stringify(answerFor(which, HIDDEN)), which.role_name);
    assert.ok(!JSON.stringify(result).includes(PASSWORD), `${which.role_name}: the password is still in the result`);
    // The provider's own object still holds what it answered.
    assert.deepEqual(w.given.answer, answerFor(which, ADDRESS), which.role_name);
  }
});

test('an answer without a sign-in in an address arrives as it was given', async (t) => {
  const w = world(t);
  const answer = answerFor(ROLES[0], 'https://example.com/team/x.git');
  const result = await w.ask(ROLES[0], answer);
  assert.equal(result.outcome, 'ok', result.detail);
  assert.equal(JSON.stringify(result.answer), JSON.stringify(answer));
});
