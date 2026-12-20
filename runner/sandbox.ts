// The runner's Spawner: every provider process is started through it (runner/adapters/types.ts). On Linux it runs
// the process under bubblewrap: the system is read-only, only the folders the run was given are writable, /tmp is
// private, the desktop's and the system's message sockets are hidden, there is no network unless the run may use
// it, and nothing outlives it. The behaviour is ported from sandbox_wrap in the loop scripts. Where bubblewrap
// cannot start, the process is started directly and sandboxStatus() says so. Provider details do not belong here:
// a provider's login folder arrives in extraWritable.
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Words } from '../shared/api.ts';
import type { Access, Spawner } from './adapters/types.ts';

/** What the argument list depends on besides the access: the facts about this machine, and the adapter's folders. */
export interface SandboxMachine {
  home: string;
  uid: number;
  /** Absolute folders writable whatever the access mode, for example a provider's own login folder. */
  extraWritable?: string[];
  /** Absolute folders that stay readable and unchangeable, also inside a writable folder or under /tmp. */
  extraReadonly?: string[];
  /** Existing folders shown empty inside the sandbox. */
  hidden?: string[];
}

/** How to find out whether a sandbox can be started. Everything is optional; tests replace what they need. */
export interface SandboxCheck {
  platform?: NodeJS.Platform;
  /** Replaces the real check (which starts a sandbox once). Asked only on Linux. */
  available?: () => boolean;
  /** The bubblewrap program. */
  bwrap?: string;
}

export interface SandboxOptions extends Partial<SandboxMachine>, SandboxCheck {
  /** Lets a run that changes files go ahead on Linux without a sandbox. */
  allowUnsandboxed?: boolean;
}

export interface SandboxStatus extends Words { code: 'sandbox_on' | 'sandbox_off'; sandboxed: boolean }

/** An error with both wordings. `message` holds both, so a log line or a crash report loses neither. */
export class SandboxError extends Error implements Words {
  readonly code: 'sandbox_folder_refused' | 'sandbox_missing';
  readonly tech: string;
  readonly plain: string;
  constructor(code: SandboxError['code'], tech: string, plain: string) {
    super(`${plain} (${tech})`);
    this.name = 'SandboxError';
    this.code = code;
    this.tech = tech;
    this.plain = plain;
  }
}

const isInside = (path: string, folder: string): boolean => folder === '/' || path === folder || path.startsWith(`${folder}/`);
const normal = (path: string): string => posix.normalize(path).replace(/(?<=.)\/+$/, '');

/** The folder, tidied, or a SandboxError when opening it would undo the sandbox. */
function checked(path: string, machine: SandboxMachine, writable: boolean): string {
  const refuse = (why: string): never => {
    throw new SandboxError(
      'sandbox_folder_refused',
      `refusing to ${writable ? 'make writable' : 'bind'} "${path}": ${why}`,
      'The AI was not started, because it would have been given more of this machine than its work needs.',
    );
  };
  if (!posix.isAbsolute(path)) refuse('not an absolute path');
  const folder = normal(path);
  if (folder === '/') refuse('it is the whole system');
  if (folder === '/tmp') refuse("it is the system's shared temporary folder, and the run has a private one");
  if (writable && isInside(normal(machine.home), folder)) refuse('it is or holds the home folder');
  // The user's runtime folder holds the desktop's sockets; a socket answers even through a read-only mount.
  if (isInside(`/run/user/${machine.uid}`, folder)) refuse("it is or holds the user's runtime folder");
  return folder;
}

/** The exact arguments for bwrap, without the command. Pure: no I/O. */
export function bwrapArgv(access: Access, machine: SandboxMachine): string[] {
  const binds = new Map<string, '--bind' | '--ro-bind'>();
  const writable = [...(access.mode === 'write' ? access.writable : []), ...(machine.extraWritable ?? [])];
  for (const path of writable) binds.set(checked(path, machine, true), '--bind');
  // Set last, so a folder named both ways stays read-only.
  for (const path of machine.extraReadonly ?? []) binds.set(checked(path, machine, false), '--ro-bind');
  return [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--tmpfs', '/run/user',
    ...(machine.hidden ?? []).flatMap((path) => ['--tmpfs', path]),
    // Sorted, so a folder is bound before the folders inside it and the inner rule is the one that holds.
    ...[...binds.keys()].sort().flatMap((path) => [binds.get(path)!, path, path]),
    // Its own process list: when the command ends or is stopped, everything it started ends with it, and it
    // cannot signal the runner or anything else on this machine.
    '--unshare-pid',
    '--die-with-parent',
    '--new-session',
    '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'XDG_STATE_HOME', '/tmp/state',
    '--setenv', 'XDG_CACHE_HOME', '/tmp/cache',
    '--setenv', 'XDG_CONFIG_HOME', '/tmp/config',
    ...(access.network ? [] : ['--unshare-net']),
  ];
}

/** The program's full path from the runner's own PATH, so a run's environment cannot swap in another "bwrap". */
function findProgram(name: string): string {
  if (name.includes('/')) return name;
  for (const folder of (process.env.PATH ?? '').split(delimiter)) {
    if (!posix.isAbsolute(folder)) continue;
    try {
      accessSync(join(folder, name), constants.X_OK);
      return join(folder, name);
    } catch { /* not in this folder */ }
  }
  return name;
}

const thisMachine = (): SandboxMachine => ({
  home: homedir(),
  uid: process.getuid?.() ?? 0,
  // A socket answers without a network and through a read-only mount, so the system's message bus is hidden.
  // Only where it exists: bwrap cannot make a folder on the read-only system.
  hidden: ['/run/dbus'].filter((path) => existsSync(path)),
});

/** The folder a link leads to, or the path itself when there is nothing there yet. */
function target(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** Whether a sandbox can be started here, and if not, why (technical). */
function probe(check: SandboxCheck): { ok: boolean; why: string } {
  const platform = check.platform ?? process.platform;
  if (platform !== 'linux') return { ok: false, why: `no sandbox on ${platform}` };
  if (check.available) return check.available() ? { ok: true, why: '' } : { ok: false, why: 'bubblewrap (bwrap) is not available' };
  // Start a real one: the program can be installed on a machine that does not let it make a sandbox.
  const args = bwrapArgv({ mode: 'read', writable: [], tools: [], network: false }, thisMachine());
  const run = spawnSync(findProgram(check.bwrap ?? 'bwrap'), [...args, '--', process.execPath, '--version'], { encoding: 'utf8', timeout: 10_000 });
  if (run.status === 0) return { ok: true, why: '' };
  const reason = run.error?.message ?? run.stderr.trim().split('\n')[0];
  return { ok: false, why: `bubblewrap (bwrap) cannot start a sandbox: ${reason || `ended by ${run.signal ?? run.status}`}` };
}

export function sandboxAvailable(check: SandboxCheck = {}): boolean {
  return probe(check).ok;
}

/** Which of the two this machine does, for the screen that shows it. */
export function sandboxStatus(check: SandboxCheck = {}): SandboxStatus {
  const { ok, why } = probe(check);
  return ok
    ? {
        code: 'sandbox_on',
        sandboxed: true,
        tech: 'bubblewrap sandbox: read-only system, private /tmp, only the listed folders writable, no network unless the run allows it',
        plain: 'On this machine the AI can change only the folders its work needs. The rest is closed to changes.',
      }
    : {
        code: 'sandbox_off',
        sandboxed: false,
        tech: `no sandbox (${why}): processes start directly`,
        plain: 'On this machine nothing keeps the AI inside the project folder, so only its own permissions limit it.',
      };
}

/** A plain child_process spawn: no limits of its own. */
export const passThroughSpawner: Spawner = (command, args, options) => spawn(command, args, options);

/**
 * The Spawner for one run. Throws a SandboxError for a folder that must not be opened, and on Linux when a run that
 * changes files cannot be sandboxed (unless allowUnsandboxed).
 */
export function createSandboxSpawner(access: Access, options: SandboxOptions = {}): Spawner {
  const found = probe(options);
  if (!found.ok) {
    if ((options.platform ?? process.platform) === 'linux' && access.mode === 'write' && !options.allowUnsandboxed) {
      throw new SandboxError(
        'sandbox_missing',
        `refusing to run a write job unsandboxed: ${found.why}`,
        'The AI was not started, because this machine cannot keep it inside the project folder. Ask whoever looks after the machine to set that up.',
      );
    }
    return passThroughSpawner;
  }

  const machine: SandboxMachine = { ...thisMachine(), ...options };
  const argv = bwrapArgv(access, machine); // refuses bad folders now, not at the first start
  // That check reads names only, and a link can lead to a folder that must not be opened: check where they lead too.
  bwrapArgv({ ...access, writable: access.writable.map(target) }, {
    ...machine, home: target(machine.home), extraWritable: machine.extraWritable?.map(target), extraReadonly: machine.extraReadonly?.map(target),
  });
  const program = findProgram(options.bwrap ?? 'bwrap');
  const bound = [...(access.mode === 'write' ? access.writable : []), ...(machine.extraWritable ?? []), ...(machine.extraReadonly ?? [])].map(normal);

  return (command, args, spawnOptions) => {
    const { cwd } = spawnOptions;
    const folder = normal(posix.resolve(typeof cwd === 'object' ? fileURLToPath(cwd.href) : (cwd ?? process.cwd())));
    // A working folder under /tmp is hidden by the private /tmp, so it is put back, read-only.
    const hidden = folder.startsWith('/tmp/') && !bound.some((path) => isInside(folder, path));
    const full = hidden ? bwrapArgv(access, { ...machine, extraReadonly: [...(machine.extraReadonly ?? []), folder] }) : argv;
    // shell: false, or Node would hand the whole line to a shell outside the sandbox.
    return spawn(program, [...full, '--', command, ...args], { ...spawnOptions, shell: false });
  };
}
