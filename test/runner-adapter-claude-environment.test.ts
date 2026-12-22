// What the Claude Code adapter puts in the environment of a run and of the version check: a short list from the runner's
// own, never the whole of it. A fake Spawner runs a small Node program: no Claude Code and no network. Every value set
// here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { RoleRun, Spawner } from '../runner/adapters/types.ts';
import { passThroughSpawner } from '../runner/process.ts';

const NOT_PASSED = [
  'NPM_TOKEN', 'GH_TOKEN', 'CARGO_REGISTRY_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK', 'VIBMNGR_JOIN_CODE',
  'SOME_UNKNOWN_SETTING',
];
const PASSED = [
  'PATH', 'HOME', 'LC_MESSAGES', 'HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL',
];
const IDENTITY = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];

const ANSWER = `console.log(JSON.stringify({ type: 'result', is_error: false, result: 'done' }));`;

function put(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** What each variable was before a test first changed it. */
const originals = new WeakMap<TestContext, Map<string, string | undefined>>();

/** Sets (or, with undefined, removes) variables of this process, and puts them back when the test ends. */
function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  let before = originals.get(t);
  if (!before) {
    const kept = new Map<string, string | undefined>();
    originals.set(t, (before = kept));
    t.after(() => { for (const [name, value] of kept) put(name, value); });
  }
  for (const [name, value] of Object.entries(values)) {
    if (!before.has(name)) before.set(name, process.env[name]);
    put(name, value);
  }
}

/** A made-up value for each name. PATH stays, because the program that stands in for Claude Code is found with it. */
const madeUp = (names: string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, name === 'PATH' ? process.env.PATH! : `made-up-${name.toLowerCase()}`]));

function folderFor(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'claude-environment-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  return cwd;
}

async function runWith(t: TestContext, script: string, more: Partial<RoleRun> = {}) {
  const cwd = folderFor(t);
  const log: string[] = [];
  const environments: NodeJS.ProcessEnv[] = [];
  const spawner: Spawner = (_command, _args, options) => {
    environments.push(options.env!);
    return spawn(process.execPath, ['-e', script], options);
  };
  const result = await createClaudeCodeAdapter({ graceMs: 200 }).run({
    runId: 'run-1', cwd, system: '', prompt: 'Add the button.', model: 'sonnet', effort: 'high',
    access: { mode: 'write', writable: [cwd], tools: ['read', 'edit', 'shell'], network: false },
    budget: { maxSeconds: 30 }, env: {}, spawn: spawner, signal: new AbortController().signal,
    log: (c) => log.push(c), ...more,
  });
  return { result, log: log.join(''), env: environments[0]! };
}

async function checkWith(script: string, env: Record<string, string> = {}) {
  const environments: NodeJS.ProcessEnv[] = [];
  const spawner: Spawner = (_command, _args, options) => {
    environments.push(options.env!);
    return spawn(process.execPath, ['-e', script], options);
  };
  const result = await createClaudeCodeAdapter({ spawn: spawner, graceMs: 200 }).check(env);
  return { result, env: environments[0]! };
}

/** The environment of a run and that of the version check. */
async function environments(t: TestContext, own: Record<string, string> = {}): Promise<[string, NodeJS.ProcessEnv][]> {
  const run = await runWith(t, ANSWER, { env: own });
  const check = await checkWith(`console.log('1.0.0');`, own);
  assert.equal(run.result.state, 'ok');
  assert.equal(check.result.ok, true);
  return [['run', run.env], ['version check', check.env]];
}

test('keys and settings of the machine are in neither a run nor the version check', async (t) => {
  setEnv(t, madeUp(NOT_PASSED));
  for (const [which, env] of await environments(t)) {
    for (const name of NOT_PASSED) assert.ok(!(name in env), `${name} is in the environment of the ${which}`);
  }
});

test('what a run needs is passed when it is set, and is absent when it is not', async (t) => {
  const set = madeUp(PASSED);
  setEnv(t, set);
  for (const [which, env] of await environments(t)) {
    for (const name of PASSED) assert.equal(env[name], set[name], `${name} of the ${which}`);
  }

  // Without PATH the stand-in is still started: it is named by its whole path.
  setEnv(t, Object.fromEntries(PASSED.map((name) => [name, undefined])));
  for (const [which, env] of await environments(t)) {
    for (const name of PASSED) assert.ok(!(name in env), `${name} is in the environment of the ${which}`);
  }
});

test('the variables of the run win over those of the same name on the machine', async (t) => {
  const names = ['HOME', 'HTTPS_PROXY', 'ANTHROPIC_BASE_URL'];
  setEnv(t, madeUp(names));
  const own = Object.fromEntries(names.map((name) => [name, `from-the-run-${name.toLowerCase()}`]));
  for (const [which, env] of await environments(t, own)) {
    for (const name of names) assert.equal(env[name], own[name], `${name} of the ${which}`);
  }
});

test('a Claude key of the machine reaches no log line and no result, and a model name stays readable', async (t) => {
  const secrets = {
    ANTHROPIC_API_KEY: 'made-up-api-"key"-not-real',
    ANTHROPIC_AUTH_TOKEN: 'made-up-auth-token-not-real',
    CLAUDE_CODE_OAUTH_TOKEN: 'made-up-oauth-token-not-real',
  };
  setEnv(t, { ...secrets, ANTHROPIC_MODEL: 'made-up-model-name' });
  const said = `const said = Object.keys(${JSON.stringify(secrets)}).concat('ANTHROPIC_MODEL').map((n) => process.env[n]).join(' ');`;
  const noKey = (text: string, where: string) => {
    for (const value of Object.values(secrets)) {
      assert.ok(!text.includes(value) && !text.includes(JSON.stringify(value).slice(1, -1)), `a key is in ${where}`);
    }
    assert.match(text, /made-up-model-name/, `the model name is gone from ${where}`);
  };

  for (const is_error of [false, true]) {
    const run = await runWith(t, `${said} console.log(said); console.log(JSON.stringify({ type: 'result', is_error: ${is_error}, result: said }));`);
    assert.equal(run.result.state, is_error ? 'error' : 'ok');
    noKey(run.log, 'the log');
    noKey(run.result.text, 'the result');
  }
  const silent = await runWith(t, `${said} console.error(said); process.exitCode = 1;`);
  noKey(silent.log, 'the log of a run without an answer');
  noKey(silent.result.text, 'the result of a run without an answer');

  noKey((await checkWith(`${said} console.log(said);`)).result.tech, 'the version check');
  noKey((await checkWith(`${said} console.error(said); process.exitCode = 1;`)).result.tech, 'the failed version check');
});

test('a run can make a commit, with the identity of the machine and without one', async (t) => {
  // No settings file of git's gives an identity here, and git must not guess one.
  const home = folderFor(t);
  setEnv(t, { HOME: home, XDG_CONFIG_HOME: undefined, GIT_CONFIG_GLOBAL: join(home, 'none'), GIT_CONFIG_NOSYSTEM: '1' });
  const commits = `const { execFileSync } = require('node:child_process');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
git('init', '-q');
git('config', 'user.useConfigOnly', 'true');
git('commit', '-q', '--allow-empty', '-m', 'Add the button.');
console.log(JSON.stringify({ type: 'result', is_error: false, result: git('log', '-1', '--format=%an <%ae>, %cn <%ce>').trim() }));`;
  const spawner: Spawner = (_command, _args, options) => passThroughSpawner(process.execPath, ['-e', commits], options);

  const mine = { GIT_AUTHOR_NAME: 'Made Up', GIT_AUTHOR_EMAIL: 'made@up.invalid', GIT_COMMITTER_NAME: 'Also Made', GIT_COMMITTER_EMAIL: 'also@up.invalid' };
  setEnv(t, mine);
  const set = await runWith(t, '', { spawn: spawner });
  assert.equal(set.result.state, 'ok', set.result.text);
  assert.equal(set.result.text, 'Made Up <made@up.invalid>, Also Made <also@up.invalid>');

  setEnv(t, Object.fromEntries(IDENTITY.map((name) => [name, undefined])));
  const unset = await runWith(t, '', { spawn: spawner });
  assert.equal(unset.result.state, 'ok', unset.result.text);
  assert.equal(unset.result.text, 'VibMngr runner <runner@vibmngr.invalid>, VibMngr runner <runner@vibmngr.invalid>');
});
