import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers/git.ts';

test('a runner folder that cannot be written ends the start with one plain sentence', async (t) => {
  const dir = tempDir('vibmngr-home-folder-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plain-file');
  writeFileSync(file, 'x');
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, 'machine-token\n');
  const home = join(file, 'runner-home');
  const entry = fileURLToPath(new URL('../runner/index.ts', import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, VIBMNGR_RUNNER_HOME: home, VIBMNGR_RUNNER_TOKEN_FILE: tokenFile, VIBMNGR_SERVER: 'http://127.0.0.1:1' };
  delete env.VIBMNGR_JOIN_CODE;
  const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = execFile(process.execPath, [entry], { env, timeout: 15_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, out: `${stdout}${stderr}` });
    });
    child.on('error', () => undefined);
  });
  assert.ok(r.code !== 0 && r.code !== null, `expected a non-zero exit, got ${r.code}: ${r.out}`);
  assert.ok(r.out.includes(home), r.out);
  assert.match(r.out, /--home/);
  assert.match(r.out, /VIBMNGR_RUNNER_HOME/);
  assert.ok(!r.out.includes('EACCES') && !r.out.includes('ENOTDIR'), r.out);
});
