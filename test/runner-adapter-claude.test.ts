// The Claude Code adapter against recorded streams. A fake Spawner runs a small Node program that prints them: no
// Claude Code and no network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { Access, RoleRun, Spawner } from '../runner/adapters/types.ts';

const SECRET = 'test-secret-not-real';
const SCHEMA = { title: 'build', type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } };

const INIT = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'sonnet' });
const ASSISTANT = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working on it — nearly there.' }] } });
const LIMIT_EVENT = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.42, resetsAt: 1800000000 } });
const RESULT = {
  type: 'result', subtype: 'success', is_error: false, result: 'Added the button.', total_cost_usd: 0.4213, duration_ms: 61234,
  usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 5000, cache_creation_input_tokens: 700 },
  structured_output: { summary: 'Added the button.' }, session_id: 'sess-1', terminal_reason: 'completed',
};
const OK_STREAM = [INIT, '', 'not json at all', ASSISTANT, LIMIT_EVENT, JSON.stringify(RESULT)];
const errorStream = (more: object) => [INIT, JSON.stringify({ ...RESULT, structured_output: undefined, is_error: true, ...more })];

/** A program that prints these lines, then says this on stderr and ends with this code. */
const prints = (lines: string[], code = 0, stderr = '') =>
  `process.stdout.write(${JSON.stringify(lines.map((l) => `${l}\n`).join(''))}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${code};`;
const HANGS = 'setInterval(() => {}, 1000);';

interface Started { command: string; args: string[]; options: SpawnOptions; settingsFile?: string; settings?: any; stdin: string }

/** A Spawner that records what it was asked to start and runs `script` with Node in its place. */
function fakeSpawn(script: string) {
  const started: Started[] = [];
  const spawner: Spawner = (command, args, options) => {
    const at = args.indexOf('--settings');
    const settingsFile = at < 0 ? undefined : args[at + 1];
    const seen: Started = { command, args, options, settingsFile, settings: settingsFile && JSON.parse(readFileSync(settingsFile, 'utf8')), stdin: '' };
    started.push(seen);
    const child = spawn(process.execPath, ['-e', script], options);
    const end = child.stdin?.end.bind(child.stdin);
    if (child.stdin) child.stdin.end = ((text: string) => { seen.stdin = text; return end!(text); }) as typeof child.stdin.end;
    return child;
  };
  return { spawner, started };
}

const WRITE: Access = { mode: 'write', writable: [], tools: ['read', 'edit', 'shell'], network: false };

function folderFor(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'claude-adapter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  return cwd;
}

async function runWith(t: TestContext, script: string, more: Partial<RoleRun> = {}, graceMs = 200) {
  const cwd = folderFor(t);
  const log: string[] = [];
  const fake = fakeSpawn(script);
  const result = await createClaudeCodeAdapter({ graceMs }).run({
    runId: 'run-1', cwd, system: 'You are an engineer.', prompt: 'Add the button.', model: 'sonnet', effort: 'high',
    access: { ...WRITE, writable: [cwd] }, budget: { maxSeconds: 30 }, env: {}, spawn: fake.spawner,
    signal: new AbortController().signal, log: (c) => log.push(c), ...more,
  });
  return { result, log: log.join(''), cwd, started: fake.started };
}

/** The value after a flag, or undefined when the flag is absent. */
const after = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('it says what it is: Claude Code with a small, a standard and a strong model', () => {
  const adapter = createClaudeCodeAdapter();
  assert.equal(adapter.kind, 'claude-code');
  assert.deepEqual(adapter.capabilities, { edits: true, shell: true, structured: true, reportsCost: true, reportsLimits: true });
  assert.deepEqual(adapter.models().map((m) => [m.id, m.tier]), [['haiku', 'small'], ['sonnet', 'standard'], ['opus', 'strong']]);
});

test('a finished run gives the answer, the structured answer, tokens, cost and time', async (t) => {
  const out = await runWith(t, prints(OK_STREAM), { output: { schema: SCHEMA } });
  assert.deepEqual(out.result, {
    state: 'ok', text: 'Added the button.', structured: { summary: 'Added the button.' },
    usage: { tokensIn: 1200, tokensOut: 340, tokensCache: 5700, costUsd: 0.4213, costEstimated: false },
    limitsSeen: [], durationMs: 61234, exitCode: 0,
  });
  assert.equal(out.log, OK_STREAM.map((l) => `${l}\n`).join(''), 'every raw line reaches the log, as it was');
});

test('a result without a structured answer has none, also when the last line has no newline', async (t) => {
  const line = JSON.stringify({ ...RESULT, structured_output: undefined });
  const out = await runWith(t, `process.stdout.write(${JSON.stringify(line)});`);
  assert.equal(out.result.state, 'ok');
  assert.equal(out.result.text, 'Added the button.');
  assert.ok(!('structured' in out.result));
});

test('an error result is an error with its message, and what it cost is kept', async (t) => {
  const out = await runWith(t, prints(errorStream({ result: 'API Error: the request was refused' }), 1));
  assert.equal(out.result.state, 'error');
  assert.equal(out.result.text, 'API Error: the request was refused');
  assert.equal(out.result.usage.costUsd, 0.4213);
  assert.equal(out.result.exitCode, 1);
  assert.match(out.log, /error: API Error: the request was refused/);
});

test('an error result without a message says what kind it was', async (t) => {
  const listed = await runWith(t, prints(errorStream({ subtype: 'error_during_execution', result: undefined, errors: ['first thing', 'second thing'] }), 1));
  assert.equal(listed.result.text, 'first thing; second thing');
  const bare = await runWith(t, prints(errorStream({ subtype: 'error_max_turns', result: undefined }), 1));
  assert.equal(bare.result.state, 'error');
  assert.match(bare.result.text, /no message \(error_max_turns\)/);
});

test('an API error before any work, such as not being signed in, is the machine and not the task', async (t) => {
  // As Claude Code 2.1.353 answers on a machine with no login: a result line, nothing on stderr.
  const unsigned = {
    subtype: 'success', result: 'Not logged in · Please run /login', terminal_reason: 'api_error', total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  const out = await runWith(t, prints(errorStream(unsigned), 1));
  assert.equal(out.result.state, 'env_failed');
  assert.equal(out.result.text, 'Not logged in · Please run /login');
  assert.equal(out.result.exitCode, 1);

  const worked = await runWith(t, prints(errorStream({ ...unsigned, total_cost_usd: 0.2, usage: { output_tokens: 90 } }), 1));
  assert.equal(worked.result.state, 'error', 'work was done before the error, so it is an attempt');
});

test('a run stopped by its cost cap says so', async (t) => {
  const out = await runWith(t, prints(errorStream({ subtype: 'error_max_budget_usd', result: undefined }), 1));
  assert.equal(out.result.state, 'budget');
  assert.equal(out.result.usage.costUsd, 0.4213);
});

test('no result: the machine is at fault, and the first line of stderr says why', async (t) => {
  const out = await runWith(t, prints([], 1, 'Not logged in\nPlease log in first\n'));
  assert.equal(out.result.state, 'env_failed');
  assert.equal(out.result.text, 'Not logged in');
  assert.equal(out.result.exitCode, 1);
  assert.deepEqual(out.result.usage, { tokensIn: 0, tokensOut: 0, costEstimated: false });

  const silent = await runWith(t, prints([INIT, ASSISTANT]));
  assert.equal(silent.result.state, 'env_failed');
  assert.match(silent.result.text, /without an answer \(exit code 0\)/);
});

test('a program that cannot start is env_failed, and the settings file is still removed', async (t) => {
  let settingsFile = '';
  const missing = await runWith(t, '', { spawn: (_c, args, options) => { settingsFile = after(args, '--settings')!; return spawn('/nonexistent/claude', args, options); } });
  assert.equal(missing.result.state, 'env_failed');
  assert.match(missing.result.text, /ENOENT/);
  assert.ok(!existsSync(settingsFile));

  const refused = await runWith(t, '', { spawn: () => { throw new Error('the sandbox refused'); } });
  assert.equal(refused.result.state, 'env_failed');
  assert.match(refused.result.text, /the sandbox refused/);
  assert.deepEqual(readdirSync(dirname(refused.cwd)), ['work']);
});

test('the command line: every flag the loop uses, in the working folder, with the run environment', async (t) => {
  const out = await runWith(t, prints(OK_STREAM), { budget: { maxSeconds: 30, maxUsd: 7.5 }, output: { schema: SCHEMA }, env: { PROVIDER_KEY: SECRET } });
  const [{ command, args, options, settingsFile }] = out.started;
  assert.equal(command, 'claude');
  assert.equal(after(args, '-p'), 'Add the button.');
  assert.equal(after(args, '--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose'));
  assert.equal(after(args, '--model'), 'sonnet');
  assert.equal(after(args, '--effort'), 'high');
  assert.equal(after(args, '--permission-mode'), 'dontAsk');
  assert.equal(after(args, '--permission-prompts'), 'none');
  assert.ok(settingsFile);
  assert.equal(after(args, '--append-system-prompt'), 'You are an engineer.');
  assert.equal(after(args, '--max-budget-usd'), '7.5');
  assert.deepEqual(JSON.parse(after(args, '--json-schema')!), SCHEMA);
  assert.equal(options.cwd, out.cwd);
  assert.equal(options.env!.PROVIDER_KEY, SECRET);
  assert.equal(options.env!.PATH, process.env.PATH);
  assert.ok(!args.join(' ').includes(SECRET));
});

test('without a cost cap or a schema, those flags are left out', async (t) => {
  const { args } = (await runWith(t, prints(OK_STREAM), { system: '' })).started[0];
  assert.ok(!args.includes('--max-budget-usd'));
  assert.ok(!args.includes('--json-schema'));
  assert.ok(!args.includes('--append-system-prompt'));
});

test('a prompt too long for the command line, or one starting with a dash, goes in on standard input', async (t) => {
  for (const prompt of [`Read this: ${'é'.repeat(80_000)}`, '- first, add the button']) {
    const echoes = `let n = 0; process.stdin.on('data', (b) => { n += b.length; }); process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', is_error: false, result: String(n) })));`;
    const out = await runWith(t, echoes, { prompt });
    assert.equal(out.started[0].stdin, prompt);
    assert.equal(after(out.started[0].args, '-p'), '--output-format');
    assert.equal(out.result.text, String(Buffer.byteLength(prompt)));
  }
});

test('the settings file of a writing run, outside the working folder and removed afterwards', async (t) => {
  const out = await runWith(t, prints(OK_STREAM));
  const [{ settings, settingsFile }] = out.started;
  assert.deepEqual(settings.sandbox, {
    enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
    filesystem: { allowWrite: [out.cwd, '/tmp'] },
    network: { allowedDomains: [] },
  });
  assert.equal(settings.permissions.denyInsteadOfPrompting, true);
  assert.deepEqual(settings.permissions.allow, ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']);
  assert.deepEqual(settings.permissions.deny, [
    'Bash(sudo:*)', 'Bash(git push:*)', 'Bash(git tag:*)', 'Bash(git merge:*)', 'Bash(git rebase:*)',
    'Bash(ssh:*)', 'Bash(scp:*)', 'Bash(curl:*)', 'Bash(wget:*)', 'Bash(npm install:*)', 'Bash(npx:*)',
    'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.gnupg/**)', 'Read(~/.claude.json)', 'Read(~/.claude/.credentials.json)',
    'WebFetch', 'WebSearch',
  ]);
  assert.equal(dirname(dirname(settingsFile!)), dirname(out.cwd));
  assert.ok(!existsSync(settingsFile!));
  assert.deepEqual(readdirSync(dirname(out.cwd)), ['work']);
});

test('a reading run may read and nothing else', async (t) => {
  const out = await runWith(t, prints(OK_STREAM), { access: { mode: 'read', writable: [], tools: ['read'], network: false } });
  const { sandbox, permissions } = out.started[0].settings;
  assert.deepEqual(sandbox.filesystem, { allowWrite: ['/tmp'], denyWrite: [out.cwd] });
  assert.equal(sandbox.autoAllowBashIfSandboxed, false);
  assert.deepEqual(permissions.allow, ['Read', 'Grep', 'Glob']);
  for (const tool of ['Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch']) assert.ok(permissions.deny.includes(tool), tool);
});

test('the web tool is allowed only with both the tool and the network', async (t) => {
  const open = (await runWith(t, prints(OK_STREAM), { access: { ...WRITE, tools: ['web'], network: true } })).started[0].settings;
  assert.deepEqual(open.permissions.allow, ['WebFetch']);
  assert.ok(!open.permissions.deny.includes('WebFetch'));
  assert.equal(open.sandbox.network, undefined);

  const shut = (await runWith(t, prints(OK_STREAM), { access: { ...WRITE, tools: ['web'], network: false } })).started[0].settings;
  assert.deepEqual(shut.permissions.allow, []);
  assert.ok(shut.permissions.deny.includes('WebFetch'));
});

test('a secret of the run is in no file, no log line and no result', async (t) => {
  const key = 'quoted"secret-not-real';
  const lines = [
    JSON.stringify({ type: 'user', message: { content: `PROVIDER_KEY=${SECRET} OTHER=${key}` } }),
    JSON.stringify({ ...RESULT, result: `The key is ${SECRET}.`, structured_output: { summary: `${SECRET} and ${key}` } }),
  ];
  const out = await runWith(t, prints(lines), { env: { PROVIDER_KEY: SECRET, OTHER: key } });
  const everything = JSON.stringify([out.result, out.log, out.started[0].settings]);
  assert.ok(!everything.includes('secret-not-real'), everything);
  assert.equal(out.result.text, 'The key is ***.');

  const failed = await runWith(t, prints([], 1, `bad key ${SECRET}\n`), { env: { PROVIDER_KEY: SECRET } });
  assert.equal(failed.result.text, 'bad key ***');
  assert.ok(!failed.log.includes(SECRET));
});

test('stopping the run ends the process and everything it started', async (t) => {
  const stop = new AbortController();
  let pid = 0;
  const script = `const c = require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
    c.stdout.once('data', () => console.log(c.pid)); ${HANGS}`;
  const out = await runWith(t, script, { signal: stop.signal, log: (line) => { if (/^\d+\n$/.test(line)) { pid = Number(line); stop.abort(); } } });
  assert.equal(out.result.state, 'aborted');
  assert.ok(pid > 0);
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((done) => setTimeout(done, 20));
  assert.ok(!alive(pid), 'the process the run had started is still running');
  assert.ok(!existsSync(out.started[0].settingsFile!));
});

test('a run stopped before it began starts nothing', async (t) => {
  const stop = new AbortController();
  stop.abort();
  const out = await runWith(t, HANGS, { signal: stop.signal });
  assert.equal(out.result.state, 'aborted');
  assert.equal(out.started.length, 0);
});

test('a run over its time is ended, also one that ignores being asked to', async (t) => {
  for (const script of [HANGS, `process.on('SIGTERM', () => {}); ${HANGS}`]) {
    const out = await runWith(t, script, { budget: { maxSeconds: 0.3 } });
    assert.equal(out.result.state, 'timeout');
    assert.match(out.result.text, /0\.3 seconds/);
    assert.ok(!existsSync(out.started[0].settingsFile!));
  }
});

test('an answer that arrived before the time ran out still counts', async (t) => {
  const out = await runWith(t, `${prints(OK_STREAM)} ${HANGS}`, { budget: { maxSeconds: 1 } });
  assert.equal(out.result.state, 'ok');
  assert.equal(out.result.text, 'Added the button.');
});

test('a process left behind with the output open does not hold the run', async (t) => {
  const script = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { detached: true, stdio: 'inherit' }).unref(); ${prints(OK_STREAM)}`;
  const began = Date.now();
  const out = await runWith(t, script);
  assert.equal(out.result.state, 'ok');
  assert.ok(Date.now() - began < 4000, 'it waited for the leftover process');
});

/** The plain wording names no path, flag, error code or id. */
function assertPlain(text: string) {
  assert.ok(text.length > 0);
  assert.doesNotMatch(text, /[/\\]|--|ENOENT|EACCES|exit|\d/);
}

test('check: installed', async () => {
  const fake = fakeSpawn(`console.log('2.1.0 (Claude Code)');`);
  const found = await createClaudeCodeAdapter({ spawn: fake.spawner }).check({ PROVIDER_KEY: SECRET });
  assert.deepEqual(found, { ok: true, tech: 'claude --version: 2.1.0 (Claude Code)', plain: 'Claude Code is installed on this machine.' });
  assert.deepEqual(fake.started[0].args, ['--version']);
  assert.equal(fake.started[0].options.env!.PROVIDER_KEY, SECRET);
  assertPlain(found.plain);
});

test('check: not installed', async () => {
  const found = await createClaudeCodeAdapter({ command: '/nonexistent/claude' }).check({});
  assert.equal(found.ok, false);
  assert.equal(found.plain, 'Claude Code is not installed on this machine.');
  assert.match(found.tech, /\/nonexistent\/claude --version failed: ENOENT/);
  assertPlain(found.plain);
});

test('check: installed but it does not start', async () => {
  const broken = fakeSpawn(prints([], 2, `no version set, key ${SECRET}\n`));
  const found = await createClaudeCodeAdapter({ spawn: broken.spawner }).check({ PROVIDER_KEY: SECRET });
  assert.equal(found.ok, false);
  assert.equal(found.tech, 'claude --version failed: exit code 2: no version set, key ***');
  assert.equal(found.plain, 'Claude Code does not start on this machine.');
  assertPlain(found.plain);

  const thrown = await createClaudeCodeAdapter({ spawn: () => { throw new Error('refused'); } }).check({});
  assert.equal(thrown.ok, false);
  assert.match(thrown.tech, /refused/);
  assertPlain(thrown.plain);
});
