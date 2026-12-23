// A temporary folder of a run that is hard or impossible to remove does not throw away the AI's answer, which was already paid
// for, and does not take the place of the error of a run that failed.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome, openFolders } from '../runner/git.ts';
import { removeLeftoverTalks, runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { RunnerEvent, StartPayload } from '../shared/runner-api.ts';
import { tempDir } from './helpers/git.ts';

const skip = process.platform === 'win32' ? 'folders cannot be made read-only there'
  : process.getuid?.() === 0 && 'root can remove from a read-only folder, so nothing would be tested';

const NOTHING = { questions: [], summary: null };
const SCHEMA = { type: 'object', additionalProperties: false, required: ['questions', 'summary'], properties: { questions: { type: 'array' }, summary: {} } };

const payload: StartPayload = {
  kind: 'role', role_name: 'start', person_id: null, provider_id: 'pr1',
  project: { id: 'p1', key: 'N', name: 'Idea', repo_url: '', main_branch: 'main' },
  prompt: 'Ask about the idea.', schema: SCHEMA, role: { provider_kind: 'fake', model: 'fake-standard', tier: 'standard', effort: 'medium' },
  max_seconds: 30, max_usd: null, talk: { idea: 'A list of chores.', answered: [] },
};

/** A folder `name` inside `dir` that holds a file and cannot be written to. */
function readOnlyFolder(dir: string, name = 'locked'): string {
  const folder = join(dir, name);
  mkdirSync(folder);
  writeFileSync(join(folder, 'file'), 'x\n');
  chmodSync(folder, 0o555);
  return folder;
}

/**
 * A runner whose temporary folder is one of this test. `during` runs inside the provider's run, with the run and the run's
 * scratch folder, before the fake provider answers.
 */
function setup(t: TestContext, during: (run: RoleRun, scratch: string) => void) {
  const base = tempDir('vibmngr-stays-');
  const temp = join(base, 'tmp');
  mkdirSync(temp);
  const home = new RunnerHome(join(base, 'runner'));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    openFolders(base);
    rmSync(base, { recursive: true, force: true });
  });
  const events: RunnerEvent[] = [];
  const logs: string[] = [];
  const seen = { scratch: '', work: '' };
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    run: async (run) => {
      const found = readdirSync(temp).filter((n) => n.startsWith('vibmngr-run-'));
      assert.equal(found.length, 1);
      seen.scratch = join(temp, found[0]!);
      seen.work = run.cwd;
      during(run, seen.scratch);
      return fakeAdapter.run(run);
    },
  };
  const env: JobEnv = {
    home, adapters: registryOf([adapter]), defaultAdapter: 'fake', secrets: {}, emit: (e) => { events.push(e); }, log: (l) => { logs.push(l); },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' },
  };
  const talks = join(home.root, 'talks');
  /** The log lines that name `folder`: each must be one whole line. */
  const naming = (folder: string) => {
    const lines = logs.filter((l) => l.includes(folder));
    for (const l of lines) assert.match(l, /^[^\r\n\u2028\u2029]+\n$/);
    return lines;
  };
  return { env, home, temp, talks, events, logs, seen, naming };
}

test('a read-only folder in the scratch folder goes with it, and the job ends with its answer', { skip }, async (t) => {
  const s = setup(t, (_run, scratch) => { readOnlyFolder(scratch); });
  assert.deepEqual(await runJob(s.env, payload), { outcome: 'ok', answer: NOTHING });
  assert.equal(existsSync(s.seen.scratch), false);
  assert.deepEqual(s.naming(s.seen.scratch), []);
});

test('a read-only folder in the folder of a role without a repository goes with it, and the job ends with its answer', { skip }, async (t) => {
  const s = setup(t, (run) => { readOnlyFolder(run.cwd); });
  assert.deepEqual(await runJob(s.env, payload), { outcome: 'ok', answer: NOTHING });
  assert.deepEqual(readdirSync(s.talks), []);
  assert.deepEqual(s.naming(s.talks), []);
});

for (const [name, parent, folder] of [
  ['the scratch folder', (s: ReturnType<typeof setup>) => s.temp, (s: ReturnType<typeof setup>) => s.seen.scratch],
  ['the folder of a role without a repository', (s: ReturnType<typeof setup>) => s.talks, (s: ReturnType<typeof setup>) => dirname(s.seen.work)],
] as const) {
  test(`when ${name} cannot be removed, the answer is returned, the run is reported once and one line names the folder`, { skip }, async (t) => {
    const s = setup(t, () => { chmodSync(parent(s), 0o555); });
    assert.deepEqual(await runJob(s.env, payload), { outcome: 'ok', answer: NOTHING });
    assert.equal(existsSync(folder(s)), true);
    const reports = s.events.filter((e) => e.kind === 'model_run');
    assert.equal(reports.length, 1);
    assert.equal(typeof (reports[0]!.data as { cost_usd: unknown }).cost_usd, 'number');
    assert.equal(s.naming(folder(s)).length, 1, s.logs.join(''));
  });

  test(`when ${name} cannot be removed after the run threw, the error of the run comes out`, { skip }, async (t) => {
    const broke = new Error('adapter broke');
    const s = setup(t, () => { chmodSync(parent(s), 0o555); throw broke; });
    await assert.rejects(runJob(s.env, payload), (e) => e === broke);
    assert.equal(existsSync(folder(s)), true);
    assert.equal(s.naming(folder(s)).length, 1, s.logs.join(''));
  });
}

test('a leftover talk folder that holds a read-only folder is removed, and no link leads out of it', { skip }, (t) => {
  const s = setup(t, () => {});
  const outside = readOnlyFolder(s.temp, 'outside');
  const work = join(s.talks, 'killed', 'work');
  mkdirSync(work, { recursive: true });
  const locked = join(work, 'locked');
  mkdirSync(locked);
  symlinkSync(outside, join(locked, 'link'));
  chmodSync(locked, 0o555);
  removeLeftoverTalks(s.home);
  assert.deepEqual(readdirSync(s.talks), []);
  assert.equal(lstatSync(outside).mode & 0o777, 0o555);
  assert.equal(readFileSync(join(outside, 'file'), 'utf8'), 'x\n');
});
