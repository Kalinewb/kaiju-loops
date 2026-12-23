// A key in a gateway address is hidden when it is short but named as a key, and when it stands in the path, after the '#'
// or in the query without a '='. The lengths are tried on both sides of 8 and 20 (boundary value testing). Every value
// here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { Spawner } from '../runner/adapters/types.ts';
import { addressSecrets, redact } from '../runner/process.ts';

const SCHEMES = ['http://', ''];
const SHORT_KEY = 'madeupky';
const RUN = 'madeuprun12345678901';

/** The address with its secrets hidden, and the secret on its own too. */
function hides(address: string, secret: string): void {
  const secrets = addressSecrets(address);
  assert.equal(redact(address, secrets), address.replace(secret, '***'), address);
  assert.equal(redact(`the key ${secret} alone`, secrets), 'the key *** alone', address);
}

test('a value of 8 characters that is named as a key is hidden, and one of 7 stays readable', () => {
  assert.equal(SHORT_KEY.length, 8);
  const names = [
    'key', 'api_key', 'apiKey', 'X-Api-Key', 'access_token', 'client_secret', 'sig', 'PASSWORD',
    'apikey', 'APIKey', 'db.passwd', 'pwd', 'X-Amz-Signature',
  ];
  for (const scheme of SCHEMES) {
    for (const name of names) {
      hides(`${scheme}gateway.invalid/v1?${name}=${SHORT_KEY}`, SHORT_KEY);
      hides(`${scheme}gateway.invalid/v1?v=2&${name}=${SHORT_KEY}#part`, SHORT_KEY);
      assert.deepEqual(addressSecrets(`${scheme}gateway.invalid/v1?${name}=${SHORT_KEY.slice(1)}`), [], name);
    }
    for (const name of ['monkey', 'keyboard', 'version', 'signal']) {
      assert.deepEqual(addressSecrets(`${scheme}gateway.invalid/v1?${name}=${SHORT_KEY}`), [], name);
    }
  }
});

test('a percent-encoded name and value are understood, and the value is hidden in both spellings', () => {
  const written = 'made%2Fupky';
  const decoded = 'made/upky';
  for (const scheme of SCHEMES) {
    for (const name of ['api%5Fkey', 'X%2DApi%2D%4Bey']) {
      const secrets = addressSecrets(`${scheme}gateway.invalid/v1?${name}=${written}`);
      assert.equal(redact(`a ${written} b ${decoded}`, secrets), 'a *** b ***', name);
    }
    // 9 characters as written, 7 decoded.
    assert.deepEqual(addressSecrets(`${scheme}gateway.invalid/v1?key=mad%2Fupk`), []);
  }
});

test("a run of 20 letters and digits is hidden in the path, as the fragment and as a query part without '='", () => {
  assert.equal(RUN.length, 20);
  for (const piece of [RUN, `sk-made-up-${RUN}`]) {
    for (const rest of [`${piece}/chat/v1`, `api/${piece}/v1`, `api/v1/${piece}`, `api/v1#${piece}`, `api/v1?v=2&${piece}`]) {
      hides(`https://gateway.invalid/${rest}`, piece);
    }
    hides(`https://gateway.invalid#${piece}`, piece);
    hides(`https://gateway.invalid?${piece}&v=2`, piece);
  }
  const written = 'madeup%5Frun12345678901';
  const secrets = addressSecrets(`https://gateway.invalid/${written}/v1`);
  assert.equal(redact(`a ${written} b ${decodeURIComponent(written)}`, secrets), 'a *** b ***');
});

test("a run of 19, one without a digit or a letter, a UUID, a model's name and a text without '://' stay readable", () => {
  const readable = [
    RUN.slice(1), 'madeuprunwithoutdigi', '12345678901234567890', '123e4567-e89b-42d3-a456-426614174000',
    'my-model-2024-08-06-preview', 'openai/deployments/made-up-model-4.1/v1',
  ];
  for (const piece of readable) {
    for (const rest of [`${piece}/v1`, `api/v1/${piece}`, `api/v1#${piece}`, `api/v1?${piece}`]) {
      assert.deepEqual(addressSecrets(`https://gateway.invalid/${rest}`), [], rest);
    }
  }
  for (const text of [
    RUN, `gateway.invalid/${RUN}/v1`, `gateway.invalid/v1#${RUN}`, `gateway.invalid/v1?${RUN}`, `/home/made-up/${RUN}`,
  ]) assert.deepEqual(addressSecrets(text), [], text);
});

test("a password that begins with '\\' and holds a '/' is hidden, alone and in the address", () => {
  const password = '\\passw0rd/secret';
  const address = `http://name:${password}@host:3128`;
  const secrets = addressSecrets(address);
  assert.equal(redact(`the password ${password} alone`, secrets), 'the password *** alone');
  assert.equal(redact(address, secrets), 'http://name:***@host:3128');
});

test('a run that prints a gateway address with a key in its path shows it in neither log nor result', async (t) => {
  const before = process.env.ANTHROPIC_BASE_URL;
  t.after(() => {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = before;
  });
  process.env.ANTHROPIC_BASE_URL = `https://gateway.invalid/${RUN}/v1`;
  const root = mkdtempSync(join(tmpdir(), 'named-keys-'));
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
  assert.ok(!log.join('').includes(RUN), 'the log');
  assert.ok(!result.text.includes(RUN), 'the result');
  assert.match(result.text, /https:\/\/gateway\.invalid\/\*\*\*\/v1/);
});

test('10,000 characters of pieces or of query parts end within a second, and nothing throws', () => {
  for (const piece of ['/a1', '?key=a&']) {
    const text = piece.repeat(Math.ceil(10_000 / piece.length)).slice(0, 10_000);
    for (const scheme of ['https://', '']) {
      const started = performance.now();
      assert.doesNotThrow(() => addressSecrets(`${scheme}${text}`));
      assert.ok(performance.now() - started < 1000, `${scheme}${piece}`);
    }
  }
});
