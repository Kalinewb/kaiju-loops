// Edges of saving and removing an AI provider's key: a folder that does not exist yet is created with mode 0700 and the
// file with 0600, and a secrets.json that cannot be read (it is a folder, or has no read rights) is never replaced and
// leaves no temporary file behind. The keys are fake and every case uses its own temporary folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE, providerKey, removeProviderKey, saveProviderKey } from '../server/engine/keys.ts';
import { tempDir } from './helpers/git.ts';

const KEY = 'sk-test-0123456789abcdefXYZ-not-a-real-key';
const UNREADABLE = 'The saved keys could not be read, so nothing was changed.';

function folder(t: { after: (fn: () => void) => void }): string {
  const dir = tempDir('vibmngr-keys-edges-');
  t.after(() => {
    try { chmodSync(join(dir, SECRETS_FILE), 0o600); } catch { /* not a file we changed */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
const tmpLeft = (dir: string) => readdirSync(dir).filter((n) => n.endsWith('.tmp'));

test('saving into a folder that does not exist yet creates it with mode 0700 and the file with 0600', (t) => {
  const dir = join(folder(t), 'a', 'b', 'data');
  assert.equal(saveProviderKey(dir, 'acme', KEY), true);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, SECRETS_FILE)).mode & 0o777, 0o600);
  assert.equal(providerKey(dir, 'acme'), KEY);
  assert.deepEqual(tmpLeft(dir), []);
});

test('when secrets.json is a folder, no key is read, saving and removing throw and nothing is left behind', (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, SECRETS_FILE));
  assert.equal(providerKey(dir, 'acme'), undefined);
  assert.throws(() => saveProviderKey(dir, 'acme', KEY), { message: UNREADABLE });
  assert.throws(() => removeProviderKey(dir, 'acme'), { message: UNREADABLE });
  assert.equal(statSync(join(dir, SECRETS_FILE)).isDirectory(), true);
  assert.deepEqual(tmpLeft(dir), []);
});

test('a secrets.json with no rights behaves the same and keeps its contents', (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read the file anyway');
  const dir = folder(t);
  const file = join(dir, SECRETS_FILE);
  const before = JSON.stringify({ providers: { other: { api_key: 'sk-other-not-a-real-key' } } });
  writeFileSync(file, before, { mode: 0o600 });
  chmodSync(file, 0o000);
  assert.equal(providerKey(dir, 'other'), undefined);
  assert.throws(() => saveProviderKey(dir, 'acme', KEY), { message: UNREADABLE });
  assert.throws(() => removeProviderKey(dir, 'other'), { message: UNREADABLE });
  assert.deepEqual(tmpLeft(dir), []);
  chmodSync(file, 0o600);
  assert.equal(readFileSync(file, 'utf8'), before);
});
