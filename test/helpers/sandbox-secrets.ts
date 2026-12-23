// What the tests of the sandbox's hidden files share: a made-up home with planted values, and the arguments for bwrap.
import type { TestContext } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Access } from '../../runner/adapters/types.ts';
import { createSandboxSpawner } from '../../runner/sandbox.ts';
import type { SandboxOptions } from '../../runner/sandbox.ts';

export const PLANTED = 'planted-fake-value';

export const standIn = (file: string): string => fileURLToPath(new URL(`../../runner/stand-ins/${file}`, import.meta.url));

/** Whether the arguments hold this run of words. */
export const has = (args: string[], words: string[]): boolean => args.some((_, i) => words.every((word, j) => args[i + j] === word));

/** A folder of its own under the temporary folder, with no links in its path. */
export async function folder(t: TestContext): Promise<string> {
  // /tmp where there is one: it is what the sandbox makes private, and short enough for a socket's path.
  const path = await realpath(await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'vibmngr-sandbox-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

export async function plant(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${PLANTED}\n`);
}

/** A fake home holding the named folders (each with a planted key) and files. */
export async function fakeHome(t: TestContext, folders: string[], files: string[]): Promise<string> {
  const home = join(await folder(t), 'home');
  await mkdir(home);
  for (const name of folders) await plant(join(home, name, 'key'));
  for (const name of files) await plant(join(home, name));
  return home;
}

export interface Ended { code: number | null; out: string; err: string }
export function ended(child: ChildProcess): Promise<Ended> {
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk) => { out += chunk; });
  child.stderr?.on('data', (chunk) => { err += chunk; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

/** The arguments the Spawner really passes, taken from a stand-in for bwrap, so no sandbox is needed. */
export async function argsFor(t: TestContext, given: Access, options: SandboxOptions): Promise<string[]> {
  const bwrap = join(await folder(t), 'stand-in');
  await writeFile(bwrap, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`);
  await chmod(bwrap, 0o755);
  const spawner = createSandboxSpawner(given, { uid: 1234, platform: 'linux', available: () => true, bwrap, ...options });
  const args = JSON.parse((await ended(spawner('tool', [], { cwd: '/', stdio: 'pipe' }))).out) as string[];
  return args.slice(0, args.indexOf('--'));
}
