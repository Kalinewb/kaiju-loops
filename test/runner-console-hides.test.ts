// What the runner prints to its console (the machine's journal) hides its token, the keys of its jobs, this computer's
// proxy passwords and sign-ins in addresses. A made-up server answers with error texts that carry them.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hideForConsole } from '../runner/console.ts';
import { Runner, configFromArgs } from '../runner/index.ts';
import { RunnerHome } from '../runner/git.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { tempDir } from './helpers/git.ts';

const TOKEN = 'made-up-runner-token';
const KEY = 'made-up-provider-key';
const PASSWORD = 'made-up-password';
const ADDRESS = `https://ada:${PASSWORD}@git.example.test/repo.git`;
const HIDDEN = 'https://ada:***@git.example.test/repo.git';
const LEAK = `token ${TOKEN}, key ${KEY}, at '${ADDRESS}'`;
const SAFE = `token ***, key ***, at '${HIDDEN}'`;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A runner with a token, in front of a server that is only `answer`, and what it prints as errors. */
function world(t: TestContext, answer: (path: string) => Response) {
  const home = tempDir('vibmngr-console-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'token'), `${TOKEN}\n`);
  const printed: string[] = [];
  t.mock.method(console, 'error', (line: string) => { printed.push(line); });
  const net: typeof fetch = async (input) => answer(new URL(String(input)).pathname.replace('/api/runner/', ''));
  const runner = new Runner({
    ...configFromArgs([], { VIBMNGR_SERVER: 'http://server.example.test', VIBMNGR_RUNNER_HOME: home }).config, fetch: net,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  });
  t.after(() => runner.stop());
  return { home, runner, printed };
}

/** Claims one job that came with the provider key and runs it to its end. */
const claimed = (path: string): Response | undefined => {
  if (path === 'hello') return json(200, { discard: [] });
  if (path === 'claim') {
    const payload = { kind: 'checks', project: { id: 'p1', key: 'DEMO', repo_url: null, main_branch: 'main' }, task: { id: 'DEMO-1' }, attempt: { n: 1 } };
    return json(200, { job: { id: 'job-1', connection: { api_key: KEY, base_url: 'http://ai.example.test' }, payload } });
  }
  return undefined;
};

test('the heartbeat line hides the token, a key of a job in hand and a sign-in in an address', async (t) => {
  const w = world(t, (path) => claimed(path) ?? (path === 'heartbeat' ? json(400, { error: LEAK }) : json(200, {})));
  await w.runner.runOnce();
  w.printed.length = 0;
  await w.runner.beat();
  assert.deepEqual(w.printed, [`heartbeat: ${SAFE}`]);
});

test('the log line and the report lines hide them', async (t) => {
  const w = world(t, (path) => claimed(path) ?? (/\/(log|events|finish)$/.test(path) ? json(400, { error: LEAK }) : json(200, {})));
  await w.runner.runOnce();
  assert.ok(w.printed.includes(`log: ${SAFE}`), w.printed.join('\n'));
  assert.ok(w.printed.includes(`reporting job job-1: ${SAFE}`), w.printed.join('\n'));
  for (const secret of [TOKEN, KEY, PASSWORD]) assert.ok(!w.printed.join('\n').includes(secret));
});

test('the worktree-removal line hides them', async (t) => {
  // The project's name carries the secrets: the line names it.
  const project = `${KEY} ${TOKEN} ${ADDRESS}`;
  const w = world(t, (path) => claimed(path) ?? (path === 'worktrees'
    ? json(200, { discard: [{ task_id: 'DEMO-2', n: 1, project: { key: project, main_branch: 'main' } }] })
    : json(200, { commands: [] })));
  await w.runner.runOnce();
  // A folder where the clone should be, that git cannot use, makes the removal fail.
  const at = new RunnerHome(w.home).repoDir({ key: project });
  assert.ok(at.startsWith(join(w.home, 'repos')));
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, 'HEAD'), 'not a repository\n');
  mkdirSync(join(w.home, 'worktrees', 'DEMO', 'DEMO-2-a1'), { recursive: true });
  w.printed.length = 0;
  await w.runner.beat();
  const line = w.printed.find((l) => l.startsWith('could not remove the worktree'));
  assert.ok(line, w.printed.join('\n'));
  assert.ok(line.includes(`(project *** *** ${HIDDEN})`), line);
  for (const secret of [TOKEN, KEY, PASSWORD]) assert.ok(!line.includes(secret));
});

test('sign-ins in addresses and proxy passwords are hidden without being told of them', (t) => {
  const before = process.env.HTTPS_PROXY;
  t.after(() => { if (before === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = before; });
  process.env.HTTPS_PROXY = 'http://proxy-user:made-up-proxy-password@proxy.example.test:3128';
  assert.equal(hideForConsole('refused: made-up-proxy-password'), 'refused: ***');
  assert.equal(hideForConsole(`fatal: could not read "https://ada:${PASSWORD}@git.example.test".`), 'fatal: could not read "https://ada:***@git.example.test".');
  assert.equal(hideForConsole("at https://ada:made'up-word@git.example.test/x"), 'at https://ada:***@git.example.test/x');
});

test('a text without secrets is printed unchanged', () => {
  const text = "removing old run folders: EACCES: permission denied, open '/var/lib/x' (see https://example.test/help).";
  assert.equal(hideForConsole(text), text);
});
