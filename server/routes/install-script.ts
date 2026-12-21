// Serves the runner install script at /install-runner.sh. Open on purpose: a new machine has no login and no token yet.
// The script holds no secret; the join code is only ever on the command line that runs it.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';
import type { Env } from '../http/guard.ts';

const DEFAULT_FILE = fileURLToPath(new URL('../../install/runner-install.sh', import.meta.url));
const MISSING = 'The install script is not on this server. Ask whoever set up VibMngr to update it.';

export interface InstallScriptOptions {
  /** The script's path. Defaults to install/runner-install.sh in this program's own folder. */
  file?: string;
}

/** Registered before the login check (see GuardOptions.publicRoutes). HEAD is answered from the same handler, without a body. */
export function installScriptRoute(app: Hono<Env>, options: InstallScriptOptions = {}) {
  const file = options.file ?? DEFAULT_FILE;
  app.get('/install-runner.sh', async (c) => {
    let bytes: Buffer;
    try { bytes = await readFile(file); }
    catch { return c.text(MISSING, 404, { 'cache-control': 'no-cache' }); }
    // Read on each request, so a deploy changes it at once.
    return c.body(new Uint8Array(bytes), 200, {
      'content-type': 'text/x-shellscript; charset=utf-8',
      'cache-control': 'no-cache',
    });
  });
}
