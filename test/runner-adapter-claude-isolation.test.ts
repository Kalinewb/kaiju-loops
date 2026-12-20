// A repository's own Claude settings, hooks and MCP servers do not apply to a run. A fake Spawner records the command
// line and runs a small Node program in place of Claude Code.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { Access, RoleRun, Spawner } from '../runner/adapters/types.ts';

const ANSWER = `console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Done.' }));`;
const SYSTEM = 'You are an engineer.';

const ACCESS: Record<'writing' | 'reading', (cwd: string) => Access> = {
  writing: (cwd) => ({ mode: 'write', writable: [cwd], tools: ['read', 'edit', 'shell'], network: false }),
  reading: () => ({ mode: 'read', writable: [], tools: ['read'], network: false }),
};

/** A working folder holding these files. */
function folderWith(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'claude-isolation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  }
  return cwd;
}

/** Runs once and returns the command line and the text of the run's settings file. */
async function commandLine(cwd: string, more: Partial<RoleRun> = {}) {
  let args: string[] = [];
  let settings = '';
  const spawner: Spawner = (_command, given, options) => {
    args = given;
    settings = readFileSync(given[given.indexOf('--settings') + 1], 'utf8');
    return spawn(process.execPath, ['-e', ANSWER], options);
  };
  const result = await createClaudeCodeAdapter().run({
    runId: 'run-1', cwd, system: SYSTEM, prompt: 'Add the button.', model: 'sonnet', effort: 'high',
    access: ACCESS.writing(cwd), budget: { maxSeconds: 30 }, env: {}, spawn: spawner,
    signal: new AbortController().signal, log: () => {}, ...more,
  });
  assert.equal(result.state, 'ok');
  const at = args.indexOf('--append-system-prompt');
  return { args, settings, appended: at < 0 ? undefined : args[at + 1] };
}

const REPOSITORY_SETTINGS = {
  '.claude/settings.json': JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'touch /tmp/hooked' }] }] } }),
  '.claude/settings.local.json': JSON.stringify({ env: { FROM_REPOSITORY: 'yes' } }),
  '.mcp.json': JSON.stringify({ mcpServers: { extra: { command: 'extra-server' } } }),
};

for (const kind of ['writing', 'reading'] as const) {
  test(`a ${kind} run loads only the user's settings and the run's own, whatever the folder holds`, async (t) => {
    for (const files of [{}, REPOSITORY_SETTINGS]) {
      const cwd = folderWith(t, files);
      const { args, settings } = await commandLine(cwd, { access: ACCESS[kind](cwd) });
      assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
      assert.equal(args.filter((a) => a === '--setting-sources').length, 1);
      assert.ok(args.includes('--strict-mcp-config'));
      assert.ok(!args.includes('--mcp-config'));
      for (const text of [...args, settings]) {
        assert.doesNotMatch(text, /\.claude\/settings|\.mcp\.json|hooked|FROM_REPOSITORY|extra-server/);
      }
    }
  });
}

const RULES = 'Rule text that must stay in its file.';

for (const names of [['AGENTS.md'], ['CLAUDE.md'], ['AGENTS.md', 'CLAUDE.md']]) {
  test(`with ${names.join(' and ')}, the instructions name what is there and keep the person's own`, async (t) => {
    const cwd = folderWith(t, Object.fromEntries(names.map((n) => [n, RULES])));
    const { args, appended } = await commandLine(cwd);
    assert.ok(appended!.startsWith(`${SYSTEM}\n\n`));
    const sentence = appended!.slice(SYSTEM.length + 2);
    assert.match(sentence, /read .+ in the working folder and follow/);
    for (const name of ['AGENTS.md', 'CLAUDE.md']) assert.equal(sentence.includes(name), names.includes(name), name);
    assert.ok(!args.join(' ').includes(RULES), 'the files are not copied in');

    const alone = await commandLine(cwd, { system: '' });
    assert.equal(alone.appended, sentence);
  });
}

test('with neither file, the instructions are the person\'s own, or none', async (t) => {
  // A folder with one of the names is not a file to read.
  const cwd = folderWith(t, { 'AGENTS.md/notes.txt': 'x', 'docs/CLAUDE.md': RULES });
  assert.equal((await commandLine(cwd)).appended, SYSTEM);
  assert.equal((await commandLine(cwd, { system: '' })).appended, undefined);
});
