// The keys of AI providers. They live in `<dataDir>/secrets.json` (mode 0600), never in the database, so that copies,
// exports and backups of the database never hold one (docs/ARCHITECTURE.md, Secrets). The file looks like
//   {"providers":{"<provider id>":{"api_key":"..."}}}
// A key leaves this file only inside a claim response, for a job that uses that provider (claim.ts).
// Nothing here writes a log line or builds an error text, so nothing in this file can quote the file's contents.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SECRETS_FILE = 'secrets.json';

/** The key stored for this provider, or undefined when there is none: no folder, no file, a file that cannot be read or is not in the shape above. */
export function providerKey(dataDir: string, providerId: string): string | undefined {
  if (!dataDir) return undefined; // an engine with no folder keeps nothing; never look in the current folder instead
  try {
    const file: unknown = JSON.parse(readFileSync(join(dataDir, SECRETS_FILE), 'utf8'));
    const providers = (file as { providers?: unknown } | null)?.providers;
    if (typeof providers !== 'object' || providers === null || Array.isArray(providers) || !Object.hasOwn(providers, providerId)) return undefined;
    const key = ((providers as Record<string, { api_key?: unknown } | null>)[providerId])?.api_key;
    return typeof key === 'string' && key.trim() !== '' ? key.trim() : undefined;
  } catch {
    return undefined; // missing, unreadable or not JSON: no key, and nothing said about why
  }
}
