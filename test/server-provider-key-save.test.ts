// Saving and removing an AI provider's key in `<dataDir>/secrets.json`: mode 0600, written whole through a temporary file,
// every other provider and field kept, a damaged file never touched, and no message that holds the key. The keys here are
// fake and the folder is a temporary one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE, providerKey, removeProviderKey, saveProviderKey } from '../server/engine/keys.ts';
import { tempDir } from './helpers/git.ts';

const KEY = 'sk-test-0123456789abcdefXYZ-not-a-real-key';
const OTHER = 'sk-other-9876543210zyxwvu-not-a-real-key';

function folder(t: { after: (fn: () => void) => void }): string {
  const dir = tempDir('vibmngr-keys-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const modeOf = (file: string) => statSync(file).mode & 0o777;
const read = (dir: string) => JSON.parse(readFileSync(join(dir, SECRETS_FILE), 'utf8'));

test('a saved key reads back through providerKey, trimmed, in a file with mode 0600', (t) => {
  const dir = folder(t);
  assert.equal(saveProviderKey(dir, 'acme', `  ${KEY}\n`), true);
  assert.equal(providerKey(dir, 'acme'), KEY);
  assert.deepEqual(read(dir), { providers: { acme: { api_key: KEY } } });
  assert.equal(modeOf(join(dir, SECRETS_FILE)), 0o600);
});

test('saving the same key again changes nothing and says so; a new key replaces the old one', (t) => {
  const dir = folder(t);
  assert.equal(saveProviderKey(dir, 'acme', KEY), true);
  assert.equal(saveProviderKey(dir, 'acme', ` ${KEY} `), false);
  assert.equal(saveProviderKey(dir, 'acme', OTHER), true);
  assert.equal(providerKey(dir, 'acme'), OTHER);
});

test('the final file is 0600 even when an older file was 0644', (t) => {
  const dir = folder(t);
  const file = join(dir, SECRETS_FILE);
  writeFileSync(file, JSON.stringify({ providers: { acme: { api_key: 'old' } } }));
  chmodSync(file, 0o644);
  assert.equal(modeOf(file), 0o644);
  assert.equal(saveProviderKey(dir, 'acme', KEY), true);
  assert.equal(modeOf(file), 0o600);
  chmodSync(file, 0o644);
  assert.equal(removeProviderKey(dir, 'acme'), true);
  assert.equal(modeOf(file), 0o600);
  // the same key saved over a file with wider rights still narrows it
  saveProviderKey(dir, 'acme', KEY);
  chmodSync(file, 0o644);
  assert.equal(saveProviderKey(dir, 'acme', KEY), true);
  assert.equal(modeOf(file), 0o600);
});

test('another provider and every other field survive a save and a remove', (t) => {
  const dir = folder(t);
  const file = join(dir, SECRETS_FILE);
  writeFileSync(file, JSON.stringify({ note: 'kept', providers: { second: { api_key: OTHER, label: 'kept too' } } }));
  assert.equal(saveProviderKey(dir, 'first', KEY), true);
  assert.deepEqual(read(dir), { note: 'kept', providers: { second: { api_key: OTHER, label: 'kept too' }, first: { api_key: KEY } } });
  assert.equal(providerKey(dir, 'second'), OTHER);
  assert.equal(removeProviderKey(dir, 'first'), true);
  assert.deepEqual(read(dir), { note: 'kept', providers: { second: { api_key: OTHER, label: 'kept too' } } });
  assert.equal(providerKey(dir, 'first'), undefined);
  assert.equal(providerKey(dir, 'second'), OTHER);
});

test('removing a provider that has no key, or from no file, changes nothing and returns false', (t) => {
  const dir = folder(t);
  assert.equal(removeProviderKey(dir, 'acme'), false);
  assert.deepEqual(readdirSync(dir), []);
  saveProviderKey(dir, 'second', OTHER);
  const before = readFileSync(join(dir, SECRETS_FILE), 'utf8');
  assert.equal(removeProviderKey(dir, 'acme'), false);
  assert.equal(readFileSync(join(dir, SECRETS_FILE), 'utf8'), before);
});

test('no temporary file is left behind, after a save, a remove or a refused call', (t) => {
  const dir = folder(t);
  saveProviderKey(dir, 'acme', KEY);
  saveProviderKey(dir, 'second', OTHER);
  removeProviderKey(dir, 'acme');
  assert.throws(() => saveProviderKey(dir, 'acme', '   '));
  assert.deepEqual(readdirSync(dir), [SECRETS_FILE]);
});

test('a file that is not JSON, or not the documented shape, is left byte for byte and the call throws', (t) => {
  const dir = folder(t);
  const file = join(dir, SECRETS_FILE);
  const damaged: Array<string | Buffer> = [
    `{"providers": {"acme": {"api_key": "${OTHER}"`, // cut short
    'not json at all',
    '',
    '[]',
    'null',
    '"text"',
    JSON.stringify({ providers: [] }),
    JSON.stringify({ providers: 'x' }),
    JSON.stringify({ providers: null }),
    JSON.stringify({ providers: { acme: 'text' } }),
    Buffer.from([0xff, 0xfe, 0x00, 0x7b]),
  ];
  for (const bytes of damaged) {
    writeFileSync(file, bytes);
    chmodSync(file, 0o644);
    const before = readFileSync(file);
    assert.throws(() => saveProviderKey(dir, 'acme', KEY));
    assert.throws(() => removeProviderKey(dir, 'acme'));
    assert.deepEqual(readFileSync(file), before, 'the bytes are unchanged');
    assert.equal(modeOf(file), 0o644, 'the rights are unchanged');
    assert.deepEqual(readdirSync(dir), [SECRETS_FILE], 'no temporary file');
  }
});

test('an empty key, folder or provider throws, and no message holds the key or the file', (t) => {
  const dir = folder(t);
  saveProviderKey(dir, 'second', OTHER);
  const before = readFileSync(join(dir, SECRETS_FILE), 'utf8');
  const calls: Array<() => unknown> = [
    () => saveProviderKey(dir, 'acme', ''),
    () => saveProviderKey(dir, 'acme', ' \n\t '),
    () => saveProviderKey('', 'acme', KEY),
    () => saveProviderKey(dir, '', KEY),
    () => removeProviderKey('', 'acme'),
    () => removeProviderKey(dir, ''),
  ];
  for (const call of calls) {
    assert.throws(call, (e: Error) => {
      assert.ok(e instanceof Error && e.message !== '');
      assert.ok(!e.message.includes(KEY) && !e.message.includes(OTHER) && !e.message.includes('api_key'));
      return true;
    });
  }
  assert.equal(readFileSync(join(dir, SECRETS_FILE), 'utf8'), before);
  assert.deepEqual(readdirSync(dir), [SECRETS_FILE]);
});

test('a refusal because of a damaged file does not quote the key or the file', (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, SECRETS_FILE), `{"providers":{"second":{"api_key":"${OTHER}"`);
  for (const call of [() => saveProviderKey(dir, 'acme', KEY), () => removeProviderKey(dir, 'acme')]) {
    assert.throws(call, (e: Error) => {
      assert.ok(!e.message.includes(KEY) && !e.message.includes(OTHER) && !e.message.includes('second'));
      return true;
    });
  }
});

test('saving makes the folder when it does not exist yet, and an id like __proto__ is an ordinary id', (t) => {
  const base = folder(t);
  const dir = join(base, 'nested', 'data');
  assert.equal(saveProviderKey(dir, '__proto__', KEY), true);
  assert.equal(providerKey(dir, '__proto__'), KEY);
  assert.equal(providerKey(dir, 'acme'), undefined);
  assert.equal(removeProviderKey(dir, '__proto__'), true);
  assert.equal(providerKey(dir, '__proto__'), undefined);
});

test('the functions write no log line', (t) => {
  const dir = folder(t);
  const writes: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const spy = ((chunk: unknown) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
  t.after(() => { process.stdout.write = out; process.stderr.write = err; });
  const logged: unknown[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => { logged.push(a); });
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a); });
  t.mock.method(console, 'warn', (...a: unknown[]) => { logged.push(a); });
  t.mock.method(console, 'info', (...a: unknown[]) => { logged.push(a); });
  process.stdout.write = spy; process.stderr.write = spy;
  saveProviderKey(dir, 'acme', KEY);
  removeProviderKey(dir, 'acme');
  process.stdout.write = out; process.stderr.write = err;
  assert.deepEqual(logged, []);
  assert.deepEqual(writes, []);
});
