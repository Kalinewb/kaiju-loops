// The Claude Code adapter and usage limits: the figures of its rate limit events, and a run a limit stopped. A fake
// Spawner runs a small Node program that prints recorded lines: no Claude Code and no network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { RoleRun } from '../runner/adapters/types.ts';

const FIVE_RESET = 1_800_000_000;
const WEEK_RESET = 1_800_500_000;

const event = (unifiedWindows: unknown) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows } });
const BOTH = event({ five_hour: { utilization: 0.4237, resetsAt: FIVE_RESET }, seven_day: { utilization: 0.08, resetsAt: WEEK_RESET } });
const SEEN = [
  { window: 'five_hour', usedPct: 42.4, resetsAt: FIVE_RESET * 1000 },
  { window: 'week', usedPct: 8, resetsAt: WEEK_RESET * 1000 },
];
const result = (more: object = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', total_cost_usd: 0.1, ...more });
const stopped = (text: string, more: object = {}) => result({ is_error: true, result: text, ...more });

/** A program that prints these lines, then says this on stderr and ends with this code. */
const prints = (lines: string[], code = 0, stderr = '') =>
  `process.stdout.write(${JSON.stringify(lines.map((l) => `${l}\n`).join(''))}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${code};`;

async function runWith(t: TestContext, script: string, more: Partial<RoleRun> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'claude-limits-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  return createClaudeCodeAdapter({ graceMs: 200 }).run({
    runId: 'run-1', cwd, system: '', prompt: 'Add the button.', model: 'sonnet', effort: 'high',
    access: { mode: 'write', writable: [cwd], tools: ['read', 'edit'], network: false }, budget: { maxSeconds: 30 }, env: {},
    spawn: (_command, _args, options) => spawn(process.execPath, ['-e', script], options),
    signal: new AbortController().signal, log: () => {}, ...more,
  });
}

test('both windows: percent used to one decimal and the reset time in milliseconds', async (t) => {
  const out = await runWith(t, prints([BOTH, result()]));
  assert.equal(out.state, 'ok');
  assert.deepEqual(out.limitsSeen, SEEN);
  assert.ok(!('limit' in out));
});

test('the latest event of each window wins', async (t) => {
  const later = event({ five_hour: { utilization: 0.5, resetsAt: FIVE_RESET + 60 } });
  const out = await runWith(t, prints([BOTH, later, result()]));
  assert.deepEqual(out.limitsSeen, [{ window: 'five_hour', usedPct: 50, resetsAt: (FIVE_RESET + 60) * 1000 }, SEEN[1]]);
});

test('partial and malformed events add nothing and do not fail the run', async (t) => {
  const useless = [
    JSON.stringify({ type: 'rate_limit_event' }),
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: null }),
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.9 } }),
    event(null), event('soon'), event({ five_hour: null, seven_day: { resetsAt: WEEK_RESET } }),
    event({ five_hour: { utilization: '0.5' } }),
    '{"type":"rate_limit_event","rate_limit_info":{"unifiedWin', 'null', '7',
  ];
  const none = await runWith(t, prints([...useless, result()]));
  assert.equal(none.state, 'ok');
  assert.deepEqual(none.limitsSeen, []);

  const kept = await runWith(t, prints([BOTH, ...useless, result()]));
  assert.deepEqual(kept.limitsSeen, SEEN, 'what was known stays');

  const noReset = await runWith(t, prints([event({ seven_day: { utilization: 1 } }), result()]));
  assert.deepEqual(noReset.limitsSeen, [{ window: 'week', usedPct: 100 }]);
});

test('each wording of a limit names its window, with the reset time of that window', async (t) => {
  const cases = [
    ['5-hour limit', 'five_hour', FIVE_RESET * 1000],
    ['session limit', 'five_hour', FIVE_RESET * 1000],
    ['weekly limit', 'week', WEEK_RESET * 1000],
    ['Opus limit', 'week', WEEK_RESET * 1000],
    ['Sonnet limit', 'week', WEEK_RESET * 1000],
    ['limit', 'quota', undefined],
  ] as const;
  for (const [words, window, resetsAt] of cases) {
    const text = `You've hit your ${words} · resets 7:40pm`;
    const out = await runWith(t, prints([BOTH, stopped(text)], 1));
    assert.equal(out.state, 'limit', words);
    assert.equal(out.text, text);
    assert.equal(out.limit?.window, window, words);
    assert.equal(out.limit?.resetsAt, resetsAt, words);
    assert.ok(out.limit?.tech.endsWith(text), out.limit?.tech);
    assert.deepEqual(out.limitsSeen, SEEN);
    assert.equal(out.usage.costUsd, 0.1);
  }
});

test('a limit that refused the run before any work is a limit, not the machine', async (t) => {
  const out = await runWith(t, prints([stopped('Claude AI usage limit reached', { terminal_reason: 'api_error', total_cost_usd: 0 })], 1));
  assert.equal(out.state, 'limit');
  assert.equal(out.limit?.window, 'quota');
});

test('without an event the reset time is absent: the clock time in the sentence is not read', async (t) => {
  const out = await runWith(t, prints([stopped("You've hit your 5-hour limit · resets 7:40pm")], 1));
  assert.equal(out.state, 'limit');
  assert.equal(out.limit?.window, 'five_hour');
  assert.ok(!('resetsAt' in out.limit!));
  assert.deepEqual(out.limitsSeen, []);
});

test('a limit said only on stderr, with no result, is a limit', async (t) => {
  const stderr = `${'warning: something long\n'.repeat(4000)}You've hit your weekly limit · resets Mon 9am\n`;
  const out = await runWith(t, prints([BOTH], 1, stderr));
  assert.equal(out.state, 'limit');
  assert.equal(out.text, "You've hit your weekly limit · resets Mon 9am");
  assert.equal(out.limit?.window, 'week');
  assert.equal(out.limit?.resetsAt, WEEK_RESET * 1000);
  assert.equal(out.exitCode, 1);
});

test('an answer that talks about usage limits is still an answer', async (t) => {
  const out = await runWith(t, prints([result({ result: "Added the message shown when you've hit your usage limit." })], 0, 'usage limit\n'));
  assert.equal(out.state, 'ok');
  assert.ok(!('limit' in out));
});

test('another error stays an error, and another silent end stays the machine', async (t) => {
  const failed = await runWith(t, prints([BOTH, stopped('API Error: the request was refused. The file is over the size limit.')], 1));
  assert.equal(failed.state, 'error');
  assert.ok(!('limit' in failed));
  assert.deepEqual(failed.limitsSeen, SEEN);
  const silent = await runWith(t, prints([], 1, 'Not logged in\n'));
  assert.equal(silent.state, 'env_failed');
});

test('the figures are kept when the run is stopped or runs out of time', async (t) => {
  const hangs = `${prints([BOTH])} setInterval(() => {}, 1000);`;
  const late = await runWith(t, hangs, { budget: { maxSeconds: 1 } });
  assert.equal(late.state, 'timeout');
  assert.deepEqual(late.limitsSeen, SEEN);

  const stop = new AbortController();
  const aborted = await runWith(t, hangs, { signal: stop.signal, log: () => stop.abort() });
  assert.equal(aborted.state, 'aborted');
  assert.deepEqual(aborted.limitsSeen, SEEN);
});
