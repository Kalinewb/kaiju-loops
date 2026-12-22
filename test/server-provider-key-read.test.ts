// Reading a provider's key from `<dataDir>/secrets.json` through the one reader the writers use, and a folder that cannot
// be written. The keys here are fake and the folder is a temporary one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE, providerKey, removeProviderKey, saveProviderKey } from '../server/engine/keys.ts';
import { tempDir } from './helpers/git.ts';

function folder(t: { after: (fn: () => void) => void }): string {
  const dir = tempDir('vibmngr-keys-read-');
  t.after(() => {
    try { chmodSync(dir, 0o700); } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('providerKey answers undefined for an empty folder name, no file and every file not in the documented shape', (t) => {
  assert.equal(providerKey('', 'p'), undefined);
  const dir = folder(t);
  assert.equal(providerKey(dir, 'p'), undefined);
  for (const text of ['not json', 'null', '[]', '{"providers":[]}', '{"providers":{"p":null}}', '{"providers":{"p":{"api_key":"  "}}}']) {
    writeFileSync(join(dir, SECRETS_FILE), text);
    assert.equal(providerKey(dir, 'p'), undefined, text);
  }
});

test('providerKey returns the trimmed key, and nothing for a provider that has none', (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, SECRETS_FILE), '{"providers":{"p":{"api_key":" k1 "}}}');
  assert.equal(providerKey(dir, 'p'), 'k1');
  assert.equal(providerKey(dir, 'q'), undefined);
  assert.equal(providerKey(dir, 'toString'), undefined);
});

test('after saveProviderKey and removeProviderKey, providerKey agrees with what was written', (t) => {
  const dir = folder(t);
  saveProviderKey(dir, 'p', ' k1 ');
  saveProviderKey(dir, 'q', 'k2');
  assert.equal(providerKey(dir, 'p'), 'k1');
  assert.equal(providerKey(dir, 'q'), 'k2');
  removeProviderKey(dir, 'p');
  assert.equal(providerKey(dir, 'p'), undefined);
  assert.equal(providerKey(dir, 'q'), 'k2');
});

test('a folder that cannot be written: the save throws, leaves no temporary file and keeps the earlier file byte for byte', (t) => {
  if (process.getuid?.() === 0) return t.skip('root can write to any folder');
  const dir = folder(t);
  saveProviderKey(dir, 'p', 'k1');
  const before = readFileSync(join(dir, SECRETS_FILE));
  chmodSync(dir, 0o500);
  assert.throws(() => saveProviderKey(dir, 'p', 'k2'), { message: 'The key could not be saved, so nothing was changed.' });
  chmodSync(dir, 0o700);
  assert.deepEqual(readdirSync(dir).filter((n) => /^\.secrets\.json\..*\.tmp$/.test(n)), []);
  assert.deepEqual(readFileSync(join(dir, SECRETS_FILE)), before);
  assert.equal(providerKey(dir, 'p'), 'k1');
});
