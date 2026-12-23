// A token used as the sign-in name of a proxy or gateway address is hidden, and so is a password that begins with a
// character that ends the host, which leaves an address that can be read with an empty port. The length of a token is
// tried on both sides of 20 (boundary value testing). Every value here is made up.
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
const base64 = (text: string) => Buffer.from(text).toString('base64');
const TOKEN = 'madeuptoken123456789';

test("a password that begins with '/', '?', '#' or '\\' is hidden, and the name and host stay", () => {
  for (const c of ['/', '?', '#', '\\']) {
    for (const password of [`${c}made-up-password`, `${c}made@up-password`]) {
      for (const scheme of SCHEMES) {
        for (const path of ['', '/some/path']) {
          const address = `${scheme}proxyname:${password}@proxy.invalid:3128${path}`;
          assert.ok(URL.canParse(`http://${address.replace('http://', '')}`), `${address} cannot be read`);
          const secrets = addressSecrets(address);
          const out = redact(`a ${password} b Basic ${base64(`proxyname:${password}`)}`, secrets);
          assert.equal(out, 'a *** b Basic ***', address);
          const shown = redact(address, secrets);
          assert.ok(!shown.includes('up-password'), address);
          assert.match(shown, /proxyname:?\*\*\*@proxy\.invalid:3128/, address);
          assert.equal(redact('proxyname at proxy.invalid:3128', secrets), 'proxyname at proxy.invalid:3128', address);
        }
      }
    }
    // A short one is hidden inside the address and in the base64 text.
    const secrets = addressSecrets(`http://proxyname:${c}ab@proxy.invalid:3128`);
    assert.equal(redact(`proxyname:${c}ab@proxy.invalid`, secrets), 'proxyname***proxy.invalid');
    assert.equal(redact(base64(`proxyname:${c}ab`), secrets), '***');
  }
});

test('an empty port with no sign-in behind it hides nothing of the host', () => {
  for (const scheme of SCHEMES) {
    assert.deepEqual(addressSecrets(`${scheme}host:/path`), []);
    assert.deepEqual(addressSecrets(`${scheme}host:3128/p@th?q#f`), []);
    const secrets = addressSecrets(`${scheme}host:/p@th?q#f`);
    assert.equal(redact('the host alone', secrets), 'the host alone');
  }
});

test('a name of 20 characters with a digit is hidden, alone and in the base64 text', () => {
  assert.equal(TOKEN.length, 20);
  for (const scheme of SCHEMES) {
    for (const [signIn, pair] of [
      [TOKEN, `${TOKEN}:`], [`${TOKEN}:`, `${TOKEN}:`], [`${TOKEN}:x-oauth-basic`, `${TOKEN}:x-oauth-basic`],
    ] as const) {
      const address = `${scheme}${signIn}@proxy.invalid:3128`;
      const secrets = addressSecrets(address);
      assert.equal(redact(`a ${TOKEN} b Basic ${base64(pair)}`, secrets), 'a *** b Basic ***', address);
      assert.ok(!redact(address, secrets).includes(TOKEN), address);
      assert.equal(redact('at proxy.invalid:3128', secrets), 'at proxy.invalid:3128', address);
    }
  }
});

test('a name of 19 characters, and one of 20 without a digit, stay readable', () => {
  for (const name of [TOKEN.slice(1), 'madeupnamewithoutone']) {
    for (const scheme of SCHEMES) {
      for (const signIn of [name, `${name}:`]) assert.deepEqual(addressSecrets(`${scheme}${signIn}@proxy.invalid`), []);
      const secrets = addressSecrets(`${scheme}${name}:made-up-password@proxy.invalid`);
      assert.equal(redact(`name ${name}`, secrets), `name ${name}`);
    }
  }
});

test('a percent-encoded token is hidden in both spellings, and its length is counted decoded', () => {
  const written = 'madeup%2Ftoken%3D123456789';
  const decoded = decodeURIComponent(written);
  for (const scheme of SCHEMES) {
    const secrets = addressSecrets(`${scheme}${written}@proxy.invalid`);
    assert.equal(redact(`${written} ${decoded} ${base64(`${decoded}:`)}`, secrets), '*** *** ***');
  }
  // 22 characters as written, 18 decoded.
  assert.deepEqual(addressSecrets('http://made%2Fup%2Ftoken1234@proxy.invalid'), []);
});

test('a run that prints addresses with a token or such a password shows neither in its log or result', async (t) => {
  const password = '#made-up-password';
  const set = {
    HTTPS_PROXY: `http://proxyname:${password}@proxy.invalid:3128`,
    ANTHROPIC_BASE_URL: `https://${TOKEN}@gateway.invalid`,
  };
  for (const [name, value] of Object.entries(set)) {
    const before = process.env[name];
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
    process.env[name] = value;
  }
  const root = mkdtempSync(join(tmpdir(), 'address-tokens-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const log: string[] = [];
  const script = `const said = process.env.HTTPS_PROXY + ' ' + process.env.ANTHROPIC_BASE_URL;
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
  for (const secret of [password, TOKEN]) {
    assert.ok(!log.join('').includes(secret), 'the log');
    assert.ok(!result.text.includes(secret), 'the result');
  }
  assert.match(result.text, /proxyname:\*\*\*@proxy\.invalid:3128 https:\/\/\*\*\*@gateway\.invalid/);
});

test("10,000 characters of ':@' end within a second, and nothing throws", () => {
  const text = ':@'.repeat(5_000);
  for (const scheme of SCHEMES) {
    const started = performance.now();
    assert.doesNotThrow(() => addressSecrets(`${scheme}${text}`));
    assert.ok(performance.now() - started < 1000);
  }
});
