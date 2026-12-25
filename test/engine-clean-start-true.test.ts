// A task's story says only what really happened about the unfinished work of a cut-off attempt: nothing was lost when the
// project already has all of it, and nobody started when the engineer could not be started on the computer. A real
// server, a real runner and real git; only what the engineer does in its files is written by the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun, RunState } from '../runner/adapters/types.ts';
import { words } from '../shared/words.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { BuildPayload, BuildResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60 * 1000;
const UNFINISHED = 'the unfinished version\n';
const WENT_ON = 'It goes on from where the last try was cut off.';
const ALREADY_THERE = 'Attempt 2 did not need the unfinished work of the last try, because the project already has all of it.';
const CLASH = (n: number) => `Attempt ${n} could not use the unfinished work of the last try, because the project has changed in the same places since. It started from the beginning.`;

type Step = (dir: string) => RunState;

async function world(t: { after(fn: () => unknown): void }) {
  const s = setup();
  const remote = makeRemote();
  pushCommit(remote.remote, { 'shared.txt': 'main\n' }, 'A file to work on');
  const home = tempDir('vibmngr-clean-start-true-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const steps: Step[] = [];
  /** What `shared.txt` held when each engineer started. */
  const found: string[] = [];
  const adapter = {
    ...fakeAdapter,
    async run(r: RoleRun): Promise<RoleResult> {
      found.push(readFileSync(join(r.cwd, 'shared.txt'), 'utf8'));
      const step = steps.shift();
      assert.ok(step, 'a run that the test did not expect');
      const state = step(r.cwd);
      return { text: '', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1, state, structured: { summary: 'Done.' }, ...(state === 'limit' ? { limit: { window: 'five_hour' as const, tech: 'test limit' } } : {}) };
    },
  };
  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', pollMs: 20, adapters: registryOf([adapter]) };
  const sandbox = { available: () => false, allowUnsandboxed: true };
  config.sandbox = sandbox;
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, checks: [{ cmd: 'true', expect: 'exit0' }], maxAttempts: 20 });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });

  const w = {
    remote, found, repo: join(home, 'repos', 'N'),
    /** Lets every wait that is over in real life be over now (a usage limit, the rest after a failure of the computer). */
    async job() {
      s.db.exec(`UPDATE attempts SET ended_at = ended_at - ${DAY}; UPDATE jobs SET ended_at = ended_at - ${DAY}`);
      assert.equal(await runner.runOnce(), true, 'there was a job');
    },
    /** The next build, run by the real runner and its engineer. */
    async build(step: Step) { steps.push(step); await w.job(); assert.equal(steps.length, 0, 'an engineer ran'); },
    /** The next build, on a computer with no safe place to run: the engineer is never started. */
    async noEngineer() {
      const runs = found.length;
      sandbox.allowUnsandboxed = false;
      await w.job();
      sandbox.allowUnsandboxed = true;
      assert.equal(found.length, runs, 'no engineer started');
      assert.equal(w.result().outcome, 'env_failed');
    },
    payload: () => JSON.parse(one<{ payload: string }>(s.db, "SELECT payload FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").payload) as BuildPayload,
    result: () => JSON.parse(one<{ result: string }>(s.db, "SELECT result FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").result) as BuildResult,
    lines: (code: 'work_not_used' | 'work_resumed') => all<{ text_tech: string; text_plain: string; data: string }>(s.db, "SELECT text_tech, text_plain, data FROM events WHERE task_id='N-1' AND text_code=? ORDER BY rowid", code),
  };
  return w;
}
type World = Awaited<ReturnType<typeof world>>;

/** Attempt 1 writes `shared.txt` and is cut off by a usage limit. */
const cutOff = (w: World) => w.build((dir) => { writeFileSync(join(dir, 'shared.txt'), UNFINISHED); return 'limit'; });
const conflicting = (w: World) => pushCommit(w.remote.remote, { 'shared.txt': 'the newer main version\n' }, 'Newer work');

test('kept work that the project already has is not called lost', async (t) => {
  const w = await world(t);
  await cutOff(w);
  pushCommit(w.remote.remote, { 'shared.txt': UNFINISHED }, 'The same change, from elsewhere');
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true);
  assert.equal(w.result().clean_start, 'already_there');
  const [line, ...more] = w.lines('work_not_used');
  assert.equal(more.length, 0, 'written once');
  assert.equal(line.text_plain, ALREADY_THERE);
  assert.equal(line.text_tech, 'Attempt 2 started from the main line, which already holds everything in the unfinished work of the attempt before it');
  assert.deepEqual(JSON.parse(line.data), { attempt: 2 });
  assert.deepEqual(w.lines('work_resumed'), []);
});

test('the sentence for work the project already has also reads without a number', () => {
  const w = words('work_not_used', { cause: 'already_there' });
  assert.equal(w.plain, 'This attempt did not need the unfinished work of the last try, because the project already has all of it.');
});

test('a clash found for an engineer that could not be started is said once, by the attempt that does start', async (t) => {
  const w = await world(t);
  await cutOff(w);
  conflicting(w);
  await w.noEngineer();
  assert.equal(w.result().clean_start, 'conflict', 'the computer did find the clash');
  assert.deepEqual(w.lines('work_not_used'), []);
  await w.noEngineer();
  assert.deepEqual(w.lines('work_not_used'), []);
  await w.build(() => 'error');
  assert.equal(w.payload().resume, true);
  const [line, ...more] = w.lines('work_not_used');
  assert.equal(more.length, 0, 'written once');
  assert.equal(line.text_plain, CLASH(4));
  assert.deepEqual(JSON.parse(line.data), { attempt: 4 });
});

test('work the project already has, found for an engineer that could not be started, is still not called lost', async (t) => {
  const w = await world(t);
  await cutOff(w);
  pushCommit(w.remote.remote, { 'shared.txt': UNFINISHED }, 'The same change, from elsewhere');
  await w.noEngineer();
  assert.deepEqual(w.lines('work_not_used'), []);
  await w.build(() => 'error');
  assert.deepEqual(w.lines('work_not_used').map((l) => l.text_plain), [ALREADY_THERE.replace('Attempt 2', 'Attempt 3')]);
});

test('kept work that is gone is still said to be gone after an engineer that could not be started', async (t) => {
  const w = await world(t);
  await cutOff(w);
  rmSync(w.repo, { recursive: true, force: true });
  await w.noEngineer();
  assert.deepEqual(w.lines('work_not_used'), []);
  await w.build(() => 'error');
  assert.deepEqual(w.lines('work_not_used').map((l) => l.text_plain), ['Attempt 3 could not use the unfinished work of the last try, because it is not on this computer any more. It started from the beginning.']);
});

test('work put back for an engineer that could not be started is said once, when one has started', async (t) => {
  const w = await world(t);
  await cutOff(w);
  await w.noEngineer();
  assert.equal(w.result().resumed, true, 'the work was in the files');
  assert.deepEqual(w.lines('work_resumed'), []);
  await w.build(() => 'error');
  assert.equal(w.found.at(-1), UNFINISHED);
  const [line, ...more] = w.lines('work_resumed');
  assert.equal(more.length, 0, 'written once');
  assert.equal(line.text_plain, WENT_ON);
  assert.deepEqual(JSON.parse(line.data), { attempt: 3 });
  assert.deepEqual(w.lines('work_not_used'), []);
});

test('an engineer that went on and ended in a failure of the computer keeps its line', async (t) => {
  const w = await world(t);
  await cutOff(w);
  await w.build(() => 'env_failed');
  assert.equal(w.result().outcome, 'env_failed');
  const [line, ...more] = w.lines('work_resumed');
  assert.equal(more.length, 0);
  assert.equal(line.text_plain, WENT_ON);
  assert.deepEqual(JSON.parse(line.data), { attempt: 2 });
});

test('an engineer that started clean and ended in a failure of the computer keeps its line', async (t) => {
  const w = await world(t);
  await cutOff(w);
  conflicting(w);
  await w.build(() => 'env_failed');
  assert.deepEqual(w.lines('work_not_used').map((l) => l.text_plain), [CLASH(2)]);
});

test('a result that says the project already has the work is accepted as it is', () => {
  const parsed = parseResult('build', { outcome: 'error', files_changed: [], clean_start: 'already_there' });
  assert.ok(parsed.ok);
  assert.equal((parsed.value as BuildResult).clean_start, 'already_there');
});
