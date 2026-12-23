// The keys of AI providers. They live in `<dataDir>/secrets.json` (mode 0600), never in the database, so that copies,
// exports and backups of the database never hold one (docs/ARCHITECTURE.md, Secrets). The file looks like
//   {"providers":{"<provider id>":{"api_key":"..."}}}
// A key leaves this file only inside a claim response, for a job that uses that provider (claim.ts).
// Nothing here writes a log line, and every error text is fixed, so nothing in this file can quote the file's contents
// or a key.
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const SECRETS_FILE = 'secrets.json';

/** The secrets file stopped a save or a removal, and nothing was changed: it cannot be read, is not in the documented shape, or cannot be written. */
export class KeyFileError extends Error {
  readonly reason: 'unreadable' | 'damaged' | 'not_saved';
  constructor(reason: KeyFileError['reason'], message: string) {
    super(message);
    this.reason = reason;
  }
}

/** The key stored for this provider, or undefined when there is none: no folder, no file, a file that cannot be read or is not in the shape above. */
export function providerKey(dataDir: string, providerId: string): string | undefined {
  if (!dataDir) return undefined; // an engine with no folder keeps nothing; never look in the current folder instead
  try {
    const providers = readForChange(join(dataDir, SECRETS_FILE))?.providers;
    if (!isPlain(providers) || !Object.hasOwn(providers, providerId)) return undefined;
    const entry = providers[providerId];
    const key = isPlain(entry) ? entry.api_key : undefined;
    return typeof key === 'string' && key.trim() !== '' ? key.trim() : undefined;
  } catch {
    return undefined; // missing, unreadable or not JSON: no key, and nothing said about why
  }
}

// ---- Writing. The file is rebuilt whole, written beside itself with mode 0600 and renamed over the old one, so a crash
// leaves either the old file or the new one, never half of one. A file that exists but is not in the shape above is never
// touched: the call throws and the person's other keys stay exactly as they were.

type SecretsFile = Record<string, unknown> & { providers?: Record<string, unknown> };

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The stored file read for a change: undefined when there is none; throws a fixed error when it is not in the documented shape. */
function readForChange(path: string): SecretsFile | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw new KeyFileError('unreadable', 'The saved keys could not be read, so nothing was changed.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KeyFileError('damaged', 'The saved keys file is damaged, so nothing was changed.');
  }
  if (!isPlain(parsed) || ('providers' in parsed && !isPlain(parsed.providers))) {
    throw new KeyFileError('damaged', 'The saved keys file is not in the expected form, so nothing was changed.');
  }
  return parsed as SecretsFile;
}

/** Why the saved keys cannot be used for this provider: the file cannot be read, or it (or this provider's entry) is not in the documented shape. Undefined when there is no such problem, also when there is no file. */
export function keyFileProblem(dataDir: string, providerId: string): 'unreadable' | 'damaged' | undefined {
  if (!dataDir) return undefined; // as in providerKey: never look in the current folder instead
  try {
    const providers = readForChange(join(dataDir, SECRETS_FILE))?.providers;
    if (providers && Object.hasOwn(providers, providerId) && !isPlain(providers[providerId])) return 'damaged';
    return undefined;
  } catch (e) {
    return e instanceof KeyFileError && e.reason === 'damaged' ? 'damaged' : 'unreadable';
  }
}

function setOwn(target: Record<string, unknown>, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, enumerable: true, writable: true, configurable: true }); // also safe for an id like "__proto__"
}

function writeWhole(dir: string, path: string, content: SecretsFile): void {
  const tmp = join(dir, `.${SECRETS_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = openSync(tmp, 'wx', 0o600);
    writeSync(fd, JSON.stringify(content, null, 2) + '\n');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmp, 0o600); // the umask can only narrow the mode above, but the rights are stated, not hoped for
    renameSync(tmp, path);
  } catch {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(tmp); } catch { /* nothing was created */ }
    throw new KeyFileError('not_saved', 'The key could not be saved, so nothing was changed.');
  }
}

function checkNames(dataDir: string, providerId: string): void {
  if (typeof dataDir !== 'string' || dataDir === '') throw new Error('There is no folder to keep the key in.');
  if (typeof providerId !== 'string' || providerId.trim() === '') throw new Error('There is no provider to keep the key for.');
}

function mode(path: string): number | undefined {
  try { return statSync(path).mode & 0o777; } catch { return undefined; }
}

/** Store this provider's key (trimmed), keeping every other provider and field. True when the file changed, false when it already held exactly this key with rights 0600. Throws, leaving the file as it was, when the key, folder or provider is empty or the file is damaged. */
export function saveProviderKey(dataDir: string, providerId: string, key: string): boolean {
  checkNames(dataDir, providerId);
  const trimmed = typeof key === 'string' ? key.trim() : '';
  if (trimmed === '') throw new Error('There is no key to save.');
  const path = join(dataDir, SECRETS_FILE);
  const file = readForChange(path) ?? {};
  const providers: Record<string, unknown> = isPlain(file.providers) ? file.providers : {};
  const current = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
  if (current !== undefined && !isPlain(current)) throw new KeyFileError('damaged', 'The saved keys file is not in the expected form, so nothing was changed.');
  if (current && current.api_key === trimmed && mode(path) === 0o600) return false;
  const entry: Record<string, unknown> = { ...(current ?? {}) };
  entry.api_key = trimmed;
  const nextProviders: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(providers)) setOwn(nextProviders, k, v);
  setOwn(nextProviders, providerId, entry);
  writeWhole(dataDir, path, { ...file, providers: nextProviders });
  return true;
}

/** Remove this provider's key, keeping every other provider and field. True when the file changed, false when there was nothing to remove (no file, or no key for this provider). Throws, leaving the file as it was, when the file is damaged. */
export function removeProviderKey(dataDir: string, providerId: string): boolean {
  checkNames(dataDir, providerId);
  const path = join(dataDir, SECRETS_FILE);
  const file = readForChange(path);
  if (!file || !isPlain(file.providers) || !Object.hasOwn(file.providers, providerId)) return false;
  if (!isPlain(file.providers[providerId])) throw new KeyFileError('damaged', 'The saved keys file is not in the expected form, so nothing was changed.');
  const nextProviders: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(file.providers)) if (k !== providerId) setOwn(nextProviders, k, v);
  writeWhole(dataDir, path, { ...file, providers: nextProviders });
  return true;
}
