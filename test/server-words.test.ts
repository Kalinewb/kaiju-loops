import test from 'node:test';
import assert from 'node:assert/strict';
import { ATTEMPT_FAILURE_CODES, LOOP_REASON_CODES, RED_MAIN_CODES, WAIT_CODES, WORD_CODES, isWordCode, words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { OUTCOMES, PHASES } from '../server/migrations/001-first.ts';

// Every value here is something only the technical wording may show: an id, a command, a path, a model, a hash.
const TECH_ONLY: WordParams = {
  cmd: './dev/hosting.sh', exit: 1, other: 'N-153', task: 'N-154', deps: 'N-150, N-151', person: 'Engineer 3', role: 'Engineer 3',
  rule: 'protected-paths', path: 'server/auth.ts', files: 'server/db.ts, shared/api.ts', base: 'origin/main', machine: 'machine-7f3a9c',
  state: 'asleep', provider: 'claude-code', window: 'five_hour', lease: 'lease-0a1b2c', detail: 'ENOSPC: no space left on /var', question: 'Q-12',
  from: 'claude-sonnet-4', to: 'claude-opus-4', checks: "'no QML errors anywhere in the run'", why: 'job-8d2e', by: 'token abc', goal: 'G-3', summary: 'blocking: src/x.ts:12',
  blocking: 2, engineers: 6, failing: 2, ahead: 3, minutes: 12, busy: 6, max: 6, used: 52, share: 50, count: 2, after: 2, n: 2,
  // These are the names a person gave things, which the plain texts may use.
  project: 'Notch', machineName: 'This laptop', otherTitle: 'Show the battery in the bar', goalTitle: 'Live board of what the loops do', label: 'Database changes go to the strongest setting',
  since: '01:22', until: '14:10', next: '14:10', finishBy: '24 Dec',
};
const TECH_VALUES = ['./dev/hosting.sh', 'N-153', 'N-154', 'N-150', 'protected-paths', 'server/auth.ts', 'server/db.ts', 'origin/main', 'machine-7f3a9c', 'claude-code', 'five_hour', 'lease-0a1b2c', 'ENOSPC', 'Q-12', 'claude-sonnet-4', 'claude-opus-4', 'QML', 'job-8d2e', 'token abc', 'G-3', 'src/x.ts'];

const BANNED = [
  { name: 'an id', re: /\b[A-Z]{1,3}-\d+\b/ },
  { name: 'a hash or uuid', re: /\b[0-9a-f]{7,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-/ },
  { name: 'a command or exit code', re: /\bexit\b|\bnpm\b|\bnode\b|\bgit\b|\bsh\b|\.sh\b|\bsudo\b|--\w/i },
  { name: 'a path', re: /[A-Za-z0-9_.]\/[A-Za-z0-9_.]|\.\/|~\//},
  { name: 'code formatting', re: /[`{}$<>]|\bundefined\b|\bnull\b|\bNaN\b|\[object/ },
  { name: 'a model or provider name', re: /\b(opus|sonnet|haiku|claude|anthropic|gpt|openai|gemini|codex|ollama|opencode|llama|mistral)\b/i },
  { name: 'a word the product does not use', re: /\b(oracle|gate|lane|runner|lease|heartbeat|bisect|worktree|sha)\b/i },
];

const sets: Record<string, WordParams> = { 'with every parameter': TECH_ONLY, 'with none': {}, 'with odd values': { n: 'x', ahead: -1, minutes: 'soon', exit: 'big', project: '  ', used: '', failing: 0, count: 0 } };

test('there is a code for every way an attempt can fail', () => {
  for (const outcome of OUTCOMES.filter((o) => o !== 'merged')) assert.ok(isWordCode(outcome), `attempts.outcome "${outcome}" has no words`);
  assert.deepEqual([...ATTEMPT_FAILURE_CODES].sort(), OUTCOMES.filter((o) => o !== 'merged').sort());
});

test('there is a code for every wait, every sleeping machine and every hold', () => {
  for (const phase of PHASES.filter((p) => p.startsWith('waiting_') || p === 'asleep' || p === 'held')) assert.ok(isWordCode(phase), `phases.phase "${phase}" has no words`);
  for (const code of ['waiting_pace', 'waiting_machine']) assert.ok(WAIT_CODES.includes(code as never));
});

test('there are codes for the loop states and the red main line of each stage', () => {
  for (const code of [...LOOP_REASON_CODES, ...RED_MAIN_CODES]) assert.ok(isWordCode(code), code);
  for (const stage of ['prototype', 'development', 'maintained']) assert.ok(isWordCode(`red_main_${stage}`));
});

test('every code gives a technical and a plain text, whatever it is given', () => {
  for (const code of WORD_CODES) for (const [label, params] of Object.entries(sets)) {
    const w = words(code, params);
    assert.equal(w.code, code);
    assert.ok(w.tech.trim().length > 0, `${code} ${label}: empty technical text`);
    assert.ok(w.plain.trim().length > 0, `${code} ${label}: empty plain text`);
    assert.ok(w.plain.length < 400, `${code}: plain text is too long to read at a glance`);
    assert.match(w.plain, /^[A-Z"]/, `${code}: plain text starts like a sentence`);
    assert.match(w.plain, /[.!?]$/, `${code}: plain text ends like a sentence`);
  }
});

test('a plain text never holds an id, a command, a path, a model name or a word the product does not use', () => {
  for (const code of WORD_CODES) for (const [label, params] of Object.entries(sets)) {
    const { plain } = words(code, params);
    for (const { name, re } of BANNED) assert.doesNotMatch(plain, re, `${code} ${label}: plain text holds ${name}: ${plain}`);
    for (const value of TECH_VALUES) assert.ok(!plain.includes(value), `${code} ${label}: plain text shows "${value}": ${plain}`);
  }
});

test('the technical text keeps the detail the plain one hides', () => {
  assert.equal(words('checks_failed', { n: 2, cmd: './dev/hosting.sh', exit: 1 }).tech, 'Attempt 2 failed: ./dev/hosting.sh (exit 1)');
  assert.equal(words('waiting_tests', { ahead: 3, minutes: 12 }).tech, 'waiting for the tests · 3 ahead · 12 min');
  assert.equal(words('waiting_pace', { used: 52, share: 50, next: '14:10' }).tech, 'steady pace: 52% of 50% used · next start 14:10');
  assert.match(words('asleep', { machine: 'laptop-1', since: '01:22' }).tech, /laptop-1.*01:22/);
});

test('the plain texts say what the design says', () => {
  assert.equal(words('waiting_tests', { ahead: 3, minutes: 12 }).plain, 'Waiting for the tests to start: 3 runs are ahead of it, about 12 minutes.');
  assert.equal(words('asleep', { machineName: 'This laptop', since: '01:22' }).plain, 'This laptop has not answered since 01:22. Work on it continues when it is back.');
  assert.equal(words('loop_stopped_ready').plain, 'Stopped: ready to start.');
  assert.match(words('red_main_development', { project: 'Notch', since: '01:22', failing: 2 }).plain, /^Notch: the tests fail on its main line since 01:22\. 2 checks fail\. Only Critical tasks run until it works again; a repair is being built\.$/);
  assert.match(words('checks_failed', { n: 2 }).plain, /^Attempt 2 built the change, but the tests did not pass/);
  assert.match(words('assign_escalated', { after: 2 }).plain, /failed 2 times.*stronger/);
});

test('words for a code from a newer version are still readable', () => {
  const w = words('something_new', { x: 1 });
  assert.equal(w.code, 'something_new');
  assert.equal(w.tech, 'something_new');
  assert.ok(w.plain.length > 10);
  assert.equal(isWordCode('toString'), false);
  assert.equal(isWordCode('__proto__'), false);
});
