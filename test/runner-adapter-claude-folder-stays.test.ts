// The private settings folder of a Claude Code run may not go afterwards. The run's answer was paid for, so it stays the
// answer. A fake Spawner runs a small Node program in the place of Claude Code, and makes the folder hard to remove.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { RoleRun } from '../runner/adapters/types.ts';

// Root may write into a read-only folder, and Windows has no such folders.
const skip = process.platform === 'win32' || process.getuid?.() === 0;

const RESULT = {
  type: 'result', subtype: 'success', is_error: false, result: 'Added the button.', total_cost_usd: 0.4213, duration_ms: 61234,
  usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 5000, cache_creation_input_tokens: 700 },
  structured_output: { summary: 'Added the button.' },
};
const USAGE = { tokensIn: 1200, tokensOut: 340, tokensCache: 5700, costUsd: 0.4213, costEstimated: false };
const FAILED = { ...RESULT, is_error: true, result: 'API Error: the request was refused', structured_output: undefined };

/** What to do when Claude Code would start, after its settings file was written. */
type OnStart = (at: { root: string; folder: string }) => void;
const closeParent: OnStart = ({ root }) => chmodSync(root, 0o500);

async function runWith(t: TestContext, onStart: OnStart, answer: object = RESULT, env: (root: string) => Record<string, string> = () => ({})) {
  const root = mkdtempSync(join(tmpdir(), 'claude-stays-'));
  t.after(() => {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const log: string[] = [];
  let folder = '';
  const script = `process.stdout.write(${JSON.stringify(`${JSON.stringify(answer)}\n`)});`;
  const run: RoleRun = {
    runId: 'run-1', cwd, system: '', prompt: 'Add the button.', model: 'sonnet', effort: 'high',
    access: { mode: 'write', writable: [cwd], tools: ['read', 'edit'], network: false }, budget: { maxSeconds: 30 },
    env: env(root), signal: new AbortController().signal, log: (c) => log.push(c),
    spawn: (_command, args, options) => {
      folder = dirname(args[args.indexOf('--settings') + 1]!);
      onStart({ root, folder });
      return spawn(process.execPath, ['-e', script], options);
    },
  };
  const result = await createClaudeCodeAdapter({ graceMs: 200 }).run(run);
  const lines = log.join('').split('\n');
  return { result, root, folder, lines, about: lines.filter((line) => line.includes('could not be removed')) };
}

const left = (root: string) => readdirSync(root).filter((name) => name.startsWith('.claude-run-'));

test('a finished run keeps its whole result when its settings folder stays, and one line names the folder', { skip }, async (t) => {
  const out = await runWith(t, closeParent);
  assert.deepEqual(out.result, {
    state: 'ok', text: 'Added the button.', structured: { summary: 'Added the button.' },
    usage: USAGE, limitsSeen: [], durationMs: 61234, exitCode: 0,
  });
  assert.ok(existsSync(out.folder));
  assert.equal(out.about.length, 1);
  assert.ok(out.about[0]!.includes(out.folder));
});

test('a run that ended in an error keeps its own state, message and cost', { skip }, async (t) => {
  const out = await runWith(t, closeParent, FAILED);
  assert.equal(out.result.state, 'error');
  assert.equal(out.result.text, 'API Error: the request was refused');
  assert.deepEqual(out.result.usage, USAGE);
  assert.equal(out.about.length, 1);
});

test('a start that failed keeps its own reason, not that of the removal', { skip }, async (t) => {
  const out = await runWith(t, (at) => { closeParent(at); throw new Error('no place to start it'); });
  assert.equal(out.result.state, 'env_failed');
  assert.equal(out.result.text, 'Claude Code could not be started: no place to start it');
  assert.equal(out.about.length, 1);
});

test('a secret of the run is not in the line about the folder', { skip }, async (t) => {
  const out = await runWith(t, closeParent, RESULT, (root) => ({ HIDDEN: basename(root) }));
  assert.equal(out.about.length, 1);
  assert.ok(!out.about[0]!.includes(basename(out.root)));
});

test('a settings folder that was made read-only is opened and removed, without a line', { skip }, async (t) => {
  const out = await runWith(t, ({ folder }) => chmodSync(folder, 0o500));
  assert.equal(out.result.state, 'ok');
  assert.deepEqual(left(out.root), []);
  assert.deepEqual(out.about, []);
});

test('an ordinary run leaves no settings folder and logs nothing about one', async (t) => {
  const out = await runWith(t, () => {});
  assert.equal(out.result.state, 'ok');
  assert.deepEqual(left(out.root), []);
  assert.deepEqual(out.about, []);
});
