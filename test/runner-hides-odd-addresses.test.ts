// A password in a proxy address that cannot be read, or that is one character long, is hidden too. The edges are tried on
// both sides (boundary value testing): 1, 5 and 8 or more characters. Every value here is made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import type { Spawner } from '../runner/adapters/types.ts';
import { addressSecrets, proxySecrets, redact } from '../runner/process.ts';

const NAMES = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
const BREAKING = ['/', '\\', '?', '#'];
const base64 = (text: string) => Buffer.from(text).toString('base64');

/** Takes the proxy variables away and puts them back when the test ends. Gives back how to set the one that is used. */
function proxy(t: TestContext): (address: string) => string[] {
  const before = NAMES.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of NAMES) delete process.env[name];
  return (address) => { process.env.HTTPS_PROXY = address; return proxySecrets(); };
}

/** The address with and without http://, each with the texts it must be hidden in. */
function check(set: (address: string) => string[], password: string, path = ''): void {
  for (const scheme of ['http://', '']) {
    const address = `${scheme}proxyname:${password}@proxy.invalid:3128${path}`;
    assert.throws(() => new URL(`http://${address.replace('http://', '')}`), `${address} can be read, so it tests nothing`);
    const secrets = set(address);
    const encoded = encodeURIComponent(password);
    const header = base64(`proxyname:${password}`);
    const out = redact(`a ${password} b ${encoded} c Basic ${header}`, secrets);
    assert.equal(out, 'a *** b *** c Basic ***', address);
    assert.ok(!redact(`at ${address} now`, secrets).includes(password), address);
    assert.equal(redact('proxyname at proxy.invalid:3128', secrets), 'proxyname at proxy.invalid:3128', address);
    // The ':' goes too when a shorter reading of the password, between ':' and '@', overlaps the whole one.
    assert.match(redact(`at ${address} now`, secrets), /proxyname:?\*\*\*/, address);
  }
}

test('a password with a character that breaks the address is hidden, and the name and host stay', (t) => {
  const set = proxy(t);
  for (const c of BREAKING) {
    for (const password of [`made${c}up-password`, `made${c}up1`]) check(set, password);
    const address = `http://proxyname:made${c}up-password@proxy.invalid:3128`;
    assert.equal(redact(address, set(address)), 'http://proxyname:***@proxy.invalid:3128');
  }
});

test("a second '@' in the password, or an '@' in the path, changes nothing about that", (t) => {
  const set = proxy(t);
  for (const c of BREAKING) {
    check(set, `made${c}up@pass-word`);
    // With an '@' in the path, the address itself loses its host too; the host standing alone stays.
    check(set, `made${c}up-password`, '/pa@th');
  }
});

test('a short password in an address that cannot be read is hidden inside the address and in the base64 text only', (t) => {
  const set = proxy(t);
  for (const c of BREAKING) {
    const password = `ab${c}cd`;
    for (const scheme of ['http://', '']) {
      const address = `${scheme}proxyname:${password}@proxy.invalid:3128`;
      const secrets = set(address);
      assert.equal(redact(address, secrets), `${scheme}proxyname***proxy.invalid:3128`);
      assert.equal(redact(`Basic ${base64(`proxyname:${password}`)}`, secrets), 'Basic ***');
      assert.equal(redact(`the word ${password} alone`, secrets), `the word ${password} alone`);
    }
  }
});

test('a password of one character is hidden inside the address, with and without a name, and stays elsewhere', (t) => {
  const set = proxy(t);
  for (const c of ['x', 'Y', '%2F', '%41']) {
    for (const [name, left] of [['proxyname', 'http://***proxy.invalid'], ['', 'http:***proxy.invalid']] as const) {
      const address = `http://${name}:${c}@proxy.invalid`;
      const secrets = set(address);
      // Written as '%41' it is long enough between ':' and '@' alone, so the name before it stays.
      assert.equal(redact(address, secrets), c.length === 1 ? left : `http://${name}***proxy.invalid`, address);
      const elsewhere = `x Y %2F A next: ${c} and ${c}@ too`;
      assert.equal(redact(elsewhere, secrets), elsewhere, address);
      assert.equal(redact(base64(`${name}:${decodeURIComponent(c)}`), secrets), '***', address);
    }
  }
  // Two characters are enough on their own between ':' and '@', so the name stays readable.
  assert.equal(redact('http://proxyname:pw@proxy.invalid', set('http://proxyname:pw@proxy.invalid')), 'http://proxyname***proxy.invalid');
});

test('an address without a password, and odd texts, give nothing or end within a second, and nothing throws', () => {
  for (const address of [
    'http://proxy.invalid:3128', 'proxy.invalid', 'http://proxyname@proxy.invalid', 'http://proxyname@proxy.invalid:notaport',
    '', '%%%', '@', '://@',
  ]) assert.deepEqual(addressSecrets(address), [], address);
  const started = performance.now();
  assert.deepEqual(addressSecrets('@'.repeat(10_000)), []);
  assert.ok(performance.now() - started < 1000);
  // Half of a character pair cannot be percent-encoded.
  assert.doesNotThrow(() => addressSecrets('http://proxyname:made-up-\ud800-password@proxy.invalid'));
  assert.doesNotThrow(() => addressSecrets('http://proxyname:made/up-\ud800-password@proxy.invalid'));
});

test('an address that can be read gives the same texts as before', () => {
  const fixed: [string, string[]][] = [
    ['http://proxyname:made-up-password@host:3128', ['made-up-password', 'cHJveHluYW1lOm1hZGUtdXAtcGFzc3dvcmQ=']],
    ['proxyname:made%40up-password@host:3128', ['made%40up-password', 'made@up-password', 'cHJveHluYW1lOm1hZGVAdXAtcGFzc3dvcmQ=']],
    ['http://proxyname:done@host:3128', [':done@', 'cHJveHluYW1lOmRvbmU=']],
    ['http://:made-up-password@host', ['made-up-password', 'Om1hZGUtdXAtcGFzc3dvcmQ=']],
    ['  https://proxy%20name:made up pass@host:3128/p@th?q#f  ', ['made up pass', 'made%20up%20pass', 'cHJveHkgbmFtZTptYWRlIHVwIHBhc3M=']],
    ['http://proxyname:made@up-password@host', ['made@up-password', 'made%40up-password', 'cHJveHluYW1lOm1hZGVAdXAtcGFzc3dvcmQ=']],
    ['socks5://proxyname:pa ss@host:1080', [':pa ss@', ':pa%20ss@', 'cHJveHluYW1lOnBhIHNz']],
  ];
  for (const [address, texts] of fixed) assert.deepEqual(addressSecrets(address), texts, address);
});

test('a run that prints a proxy address that cannot be read shows its password in neither the log nor the result', async (t) => {
  const password = 'made/up-pass#word';
  const address = `http://proxyname:${password}@proxy.invalid:3128`;
  proxy(t)(address);
  const root = mkdtempSync(join(tmpdir(), 'odd-addresses-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const log: string[] = [];
  const script = `const said = process.env.HTTPS_PROXY;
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
  assert.ok(!log.join('').includes(password), 'the log');
  assert.ok(!result.text.includes(password), 'the result');
  assert.match(result.text, /proxyname:\*\*\*@proxy\.invalid:3128/);
});
