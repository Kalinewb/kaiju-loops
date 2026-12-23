// A key in the query of a gateway or proxy address is hidden, and so are a token or a password in three more addresses
// that can be read in another way than they were meant, or not at all. A model's name stays readable. The length of a
// key is tried on both sides of 20 (boundary value testing). Every value here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeSecrets, createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { Spawner } from '../runner/adapters/types.ts';
import { addressSecrets, redact } from '../runner/process.ts';

const SCHEMES = ['http://', ''];
const base64 = (text: string) => Buffer.from(text).toString('base64');
const KEY = 'madeupkey12345678901';

/** Sets variables of this process and puts them back when the test ends. */
function setEnv(t: TestContext, values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
    process.env[name] = value;
  }
}

test('a query value of 20 characters with a digit is hidden, as the first value and as a later one', () => {
  assert.equal(KEY.length, 20);
  for (const scheme of SCHEMES) {
    for (const query of [`key=${KEY}`, `v=2&key=${KEY}`, `key=${KEY}&v=2`, `v=2&key=${KEY}#part`]) {
      const address = `${scheme}gateway.invalid/v1?${query}`;
      const secrets = addressSecrets(address);
      assert.equal(redact(`the key ${KEY} alone`, secrets), 'the key *** alone', address);
      assert.equal(redact(address, secrets), address.replace(KEY, '***'), address);
    }
  }
});

test('a query value of 19 characters, and one of 20 without a digit, stay readable', () => {
  for (const scheme of SCHEMES) {
    for (const value of [KEY.slice(1), 'madeupvaluewithnonum']) {
      assert.deepEqual(addressSecrets(`${scheme}gateway.invalid/v1?v=2&part=${value}`), [], value);
    }
  }
});

test('a percent-encoded query value is hidden in both spellings, and its length is counted decoded', () => {
  const written = 'madeup%2Fkey%3D123456789';
  const decoded = decodeURIComponent(written);
  for (const scheme of SCHEMES) {
    for (const value of [written, decoded]) {
      const secrets = addressSecrets(`${scheme}gateway.invalid/v1?key=${value}`);
      assert.equal(redact(`a ${written} b ${decoded}`, secrets), 'a *** b ***', value);
    }
  }
  // 22 characters as written, 18 decoded.
  assert.deepEqual(addressSecrets('http://gateway.invalid/v1?part=made%2Fup%2Fkey123456'), []);
});

test('a password in the sign-in and a key in the query of one address are both hidden', () => {
  for (const scheme of SCHEMES) {
    const address = `${scheme}proxyname:made-up-password@gateway.invalid:3128/v1?key=${KEY}`;
    assert.equal(
      redact(address, addressSecrets(address)), `${scheme}proxyname:***@gateway.invalid:3128/v1?key=***`, address,
    );
  }
});

test('a token in front of a port that is none or empty is hidden alone, and a name that is no token is not', () => {
  for (const scheme of SCHEMES) {
    for (const rest of ['host:notaport', 'host:/p@th']) {
      const secrets = addressSecrets(`${scheme}${KEY}@${rest}`);
      assert.equal(redact(`a ${KEY} b Basic ${base64(`${KEY}:`)}`, secrets), 'a *** b Basic ***', rest);
      assert.ok(!redact(`${scheme}${KEY}@${rest}`, secrets).includes(KEY), rest);
      for (const name of [KEY.slice(1), 'madeupnamewithoutone']) {
        const said = `a ${name} b Basic ${base64(`${name}:`)}`;
        assert.equal(redact(said, addressSecrets(`${scheme}${name}@${rest}`)), said, `${name}@${rest}`);
      }
    }
  }
});

test('a password that begins with digits and a character that ends the host is hidden', () => {
  for (const c of ['/', '?', '#']) {
    const password = `123${c}made-up-pass`;
    for (const scheme of SCHEMES) {
      for (const port of ['3128', '80']) {
        const address = `${scheme}proxyname:${password}@proxy.invalid:${port}`;
        assert.ok(URL.canParse(`http://${address.replace('http://', '')}`), `${address} cannot be read`);
        const secrets = addressSecrets(address);
        assert.equal(redact(`a ${password} b Basic ${base64(`proxyname:${password}`)}`, secrets), 'a *** b Basic ***', address);
        assert.equal(redact(address, secrets), `${scheme}proxyname:***@proxy.invalid:${port}`, address);
      }
    }
  }
  for (const scheme of SCHEMES) {
    assert.deepEqual(addressSecrets(`${scheme}host:3128/p@th`), []);
    assert.deepEqual(addressSecrets(`${scheme}host:3128/p@other.invalid/x`), []);
  }
});

test("a variable that names a model hides nothing, unless it holds an address; a key's name wins", (t) => {
  const model = 'claude-3-5-sonnet-v2@20241022';
  const names = [
    'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION',
  ];
  // Only the variables of this test are looked at, so the machine's own Claude variables are away for its time.
  const claude = () => Object.keys(process.env).filter((name) => /^(ANTHROPIC|CLAUDE)_/.test(name));
  const own = claude().map((name) => [name, process.env[name]!] as const);
  const clear = () => { for (const name of claude()) delete process.env[name]; };
  t.after(() => { clear(); for (const [name, value] of own) process.env[name] = value; });
  clear();

  for (const name of names) process.env[name] = model;
  assert.deepEqual(claudeCodeSecrets(), []);

  process.env.ANTHROPIC_MODEL_TOKEN = 'made-up-model-token';
  assert.deepEqual(claudeCodeSecrets(), ['made-up-model-token']);
  delete process.env.ANTHROPIC_MODEL_TOKEN;

  process.env.ANTHROPIC_MODEL = 'https://proxyname:made-up-password@gateway.invalid/model';
  const secrets = claudeCodeSecrets();
  assert.equal(redact(process.env.ANTHROPIC_MODEL, secrets), 'https://proxyname:***@gateway.invalid/model');
  assert.equal(redact(model, secrets), model);
});

test('a run that prints a gateway address with a key in its query shows it in neither log nor result', async (t) => {
  setEnv(t, { ANTHROPIC_BASE_URL: `https://gateway.invalid/v1?key=${KEY}` });
  const root = mkdtempSync(join(tmpdir(), 'query-keys-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const log: string[] = [];
  const script = `const said = process.env.ANTHROPIC_BASE_URL;
console.log(said);
console.log(JSON.stringify(process.env));
console.log(JSON.stringify({ type: 'result', is_error: false, result: said }));`;
  const spawner: Spawner = (_command, _args, options) => spawn(process.execPath, ['-e', script], options);
  const result = await createClaudeCodeAdapter({ graceMs: 200 }).run({
    runId: 'run-1', cwd, system: '', prompt: 'Add the button.', model: 'sonnet', effort: 'high',
    access: { mode: 'write', writable: [cwd], tools: ['read', 'edit', 'shell'], network: false },
    budget: { maxSeconds: 30 }, env: {}, spawn: spawner, signal: new AbortController().signal, log: (c) => log.push(c),
  });
  assert.equal(result.state, 'ok');
  assert.ok(!log.join('').includes(KEY), 'the log');
  assert.ok(!result.text.includes(KEY), 'the result');
  assert.match(result.text, /https:\/\/gateway\.invalid\/v1\?key=\*\*\*/);
});

test("10,000 characters of '?a=@:' end within a second, and nothing throws", () => {
  const text = '?a=@:'.repeat(2_000);
  assert.equal(text.length, 10_000);
  for (const scheme of SCHEMES) {
    const started = performance.now();
    assert.doesNotThrow(() => addressSecrets(`${scheme}${text}`));
    assert.ok(performance.now() - started < 1000);
  }
});
