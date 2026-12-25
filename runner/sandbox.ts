// The runner's Spawner: every provider process is started through it (runner/adapters/types.ts), and so is every command
// of a task's checks (runner/run-sandbox.ts). On Linux it runs the process under bubblewrap: the system is read-only,
// only the folders the run was given are writable, /tmp is private, the desktop's and the system's message sockets, the
// container sockets and the owner's keys and sign-ins are hidden, there is no network unless the run may use it, and
// nothing outlives it. The behaviour is ported from sandbox_wrap in the loop scripts. Where bubblewrap cannot start,
// createSandboxSpawner says what is refused (on Linux, unless allowed: a build, the checks, and a reading run with
// network, start no process) and what is started directly (other systems, a reading run without network), and
// sandboxStatus() says that there is no sandbox and, on Linux, what that refuses or that the owner allowed it. Provider details do not belong here,
// beyond the list of where secrets are kept: what a provider needs for its sign-in arrives in `placed`.
//
// bwrap can pass the check made here and still fail on a later, real call: a folder that cannot be mounted, a path that
// vanished. It then ends with exit 1, like a command that failed, and what it prints says nothing certain, since a
// command can print the same words. So a caller can ask for bwrap's own status report (--json-status-fd), which holds
// an exit code only for a command that really started. It is relied on only where the check here got such a report.
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Words } from '../shared/api.ts';
import type { Access, Spawner } from './adapters/types.ts';
import { gitEnv, passThroughSpawner } from './process.ts';

export { passThroughSpawner };

/**
 * A file or folder the run sees at `to`, whatever is there or hidden there. `from` is where it really is. Neither path
 * has links in it. `to` must exist or be inside a hidden folder: bwrap cannot make it on the read-only system.
 */
export interface Placed { from: string; to: string; writable: boolean }

/** What the argument list depends on besides the access: the facts about this machine, and the adapter's folders. */
export interface SandboxMachine {
  home: string;
  uid: number;
  /** Absolute folders writable whatever the access mode. */
  extraWritable?: string[];
  /** Absolute folders that stay readable and unchangeable, also inside a writable folder or under /tmp. */
  extraReadonly?: string[];
  /** Single things shown where a file or folder is hidden, such as a provider's sign-in. */
  placed?: Placed[];
  /** Existing places outside the home folder that are hidden: the system's control sockets. */
  hidden?: string[];
  /** Absolute paths of more secrets, besides the known ones under the home folder. */
  extraSecrets?: string[];
  /** Places where this machine's variables have moved secrets to (movedSecrets). One that is or holds the home folder is left alone. */
  moved?: MovedSecret[];
  /**
   * What is on the disk, by path: where each one leads and whether that is a folder. A secret that is not listed here
   * does not exist, so there is nothing to hide; any other path leads to itself. A stand-in that is not listed is missing,
   * and its secret is then covered with nothing.
   */
  found?: Record<string, Found>;
}

export interface Found { at: string; folder: boolean }

/** A secret a variable has moved: where it is now, and the name in HOME_SECRETS it stands for. */
export interface MovedSecret { path: string; name: string }

/** How to find out whether a sandbox can be started. Everything is optional; tests replace what they need. */
export interface SandboxCheck {
  platform?: NodeJS.Platform;
  /** Replaces the real check (which starts a sandbox once). Asked only on Linux. */
  available?: () => boolean;
  /** The bubblewrap program. */
  bwrap?: string;
  /** The home folder to hide from the reason; the real one when left out. */
  home?: string;
  /** Lets a run that changes files, or one with network, go ahead on Linux without a sandbox. */
  allowUnsandboxed?: boolean;
}

export interface SandboxOptions extends Partial<SandboxMachine>, SandboxCheck {
  /** The commands are a task's checks, or the install before them, with no AI in them, so a refusal speaks of the tests. */
  checks?: boolean;
  /** More read-only folders, looked up again at each start, for what is written after the Spawner was made. */
  lateReadonly?: () => string[];
}

export interface SandboxStatus extends Words { code: 'sandbox_on' | 'sandbox_off'; sandboxed: boolean }

/** An error with both wordings. `message` holds both, so a log line or a crash report loses neither. */
export class SandboxError extends Error implements Words {
  readonly code: 'sandbox_folder_refused' | 'sandbox_missing' | 'sandbox_not_started';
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

/** Spawn options with which a caller asks to be told, through sandboxStartFailure, whether the command started. */
export type StartReportOptions = SpawnOptions & { reportStart?: boolean };

const EXIT_REPORT = /"exit-code"/;

/** For each process whose start was asked about: whether bwrap has reported an exit code, and the home folder to hide. */
const startReports = new WeakMap<ChildProcess, { started: boolean; home: string }>();

/**
 * Why the sandbox of this ended process did not start, or null when the command did start, or when nothing can tell
 * (no sandbox, or a bwrap that does not report). `code` and `stderr` are what the process ended with.
 */
export function sandboxStartFailure(child: ChildProcess, code: number | null, stderr: string): SandboxError | null {
  const report = startReports.get(child);
  // Exit 0 comes only from a command that ran.
  if (!report || report.started || !code) return null;
  const line = stderr.trim().split('\n').at(-1);
  return new SandboxError(
    'sandbox_not_started',
    `the sandbox did not start: ${pathFree(line || `bwrap ended with exit ${code}`, report.home)}`,
    'The tests could not be run on this machine: the place they run in did not start.',
  );
}

/** Starts bwrap with one more pipe, on which it writes its status. */
function spawnReporting(program: string, bwrapArgs: string[], command: string[], options: SpawnOptions & { stdio: unknown[] }, home: string): ChildProcess {
  const fd = options.stdio.length;
  const child = spawn(program, [...bwrapArgs, '--json-status-fd', String(fd), '--', ...command], { ...options, stdio: [...options.stdio, 'pipe'] as SpawnOptions['stdio'] });
  const report = { started: false, home };
  startReports.set(child, report);
  let said = '';
  child.stdio?.[fd]?.on('data', (piece: Buffer) => {
    said = (said + piece.toString('utf8')).slice(-4096);
    report.started ||= EXIT_REPORT.test(said);
  });
  return child;
}

/**
 * Where keys and sign-ins are kept, under the home folder. A list of known places, not a promise about every tool:
 * what is not named here stays readable. A hidden file reads as empty, so a name whose tool refuses an empty file needs
 * a stand-in in STAND_INS. A new name whose tool has a variable that moves it also needs a line in MOVED_FOLDERS or
 * MOVED_FILES. CLAUDE_CONFIG_DIR is left out on purpose: the provider needs that folder for its sign-in, and what is
 * shown of it is the adapter's matter.
 */
const HOME_SECRETS = [
  '.ssh', '.aws', '.gnupg', '.azure', '.config/gcloud', '.config/gh', '.netrc', '.git-credentials', '.config/git/credentials',
  '.npmrc', '.docker/config.json', '.kube', '.claude', '.claude.json', '.codex', '.gemini',
  '.cargo/credentials', '.cargo/credentials.toml', '.pypirc', '.config/pip', '.yarnrc', '.yarnrc.yml', '.gem/credentials', '.local/share/gem/credentials',
  '.composer/auth.json', '.config/composer/auth.json', '.m2/settings.xml', '.gradle/gradle.properties',
  '.nuget/NuGet/NuGet.Config', '.terraform.d/credentials.tfrc.json', '.vault-token', '.config/hub', '.config/glab-cli',
  '.config/op', '.password-store', '.local/share/keyrings', '.pgpass', '.my.cnf',
  '.m2/settings-security.xml', '.terraformrc', '.config/containers/auth.json', '.config/rclone', '.config/doctl', '.config/netlify',
  '.local/share/com.vercel.cli', '.local/share/opencode/auth.json', '.fly/config.yml', '.railway/config.json',
  '.cache/huggingface/token', '.cache/huggingface/stored_tokens',
  // Browsers keep signed-in sessions in these.
  '.mozilla', '.config/google-chrome', '.config/chromium', '.config/BraveSoftware',
  '.config/mozilla', '.librewolf', '.config/google-chrome-beta', '.config/google-chrome-unstable', '.config/microsoft-edge',
  '.config/microsoft-edge-beta', '.config/microsoft-edge-dev', '.config/vivaldi', '.config/opera',
  // The same browsers as snap or flatpak, which keep each app's files in a folder of its own.
  'snap/firefox/common/.mozilla', 'snap/chromium/common/chromium',
  ...['org.mozilla.firefox', 'org.chromium.Chromium', 'com.google.Chrome', 'com.brave.Browser', 'com.microsoft.Edge',
    'com.vivaldi.Vivaldi', 'com.opera.Opera', 'io.gitlab.librewolf-community'].map((app) => `.var/app/${app}`),
];

/**
 * A valid file with no secret in it (runner/stand-ins/) that covers a secret file whose tool treats an empty one as an
 * error and not as "no settings". By the name under the home folder; the values are full paths.
 */
const STAND_INS: Record<string, string> = Object.fromEntries(Object.entries({
  '.nuget/NuGet/NuGet.Config': 'NuGet.Config',
  '.m2/settings.xml': 'maven-settings.xml',
  '.composer/auth.json': 'empty.json',
  '.config/composer/auth.json': 'empty.json',
  '.docker/config.json': 'empty.json',
  '.terraform.d/credentials.tfrc.json': 'empty.json',
  '.m2/settings-security.xml': 'maven-settings-security.xml',
  '.config/containers/auth.json': 'empty.json',
  '.railway/config.json': 'empty.json',
  '.local/share/opencode/auth.json': 'empty.json',
}).map(([name, file]) => [name, fileURLToPath(new URL(`./stand-ins/${file}`, import.meta.url))]));

/** Variables that name the folder to use instead of one under the home folder. */
const MOVED_FOLDERS: [variable: string, folder: string][] = [
  ['XDG_CONFIG_HOME', '.config'], ['XDG_DATA_HOME', '.local/share'], ['CARGO_HOME', '.cargo'], ['GRADLE_USER_HOME', '.gradle'],
  ['COMPOSER_HOME', '.composer'], ['DOCKER_CONFIG', '.docker'], ['CODEX_HOME', '.codex'], ['GNUPGHOME', '.gnupg'],
  ['AZURE_CONFIG_DIR', '.azure'], ['CLOUDSDK_CONFIG', '.config/gcloud'], ['GH_CONFIG_DIR', '.config/gh'],
  ['PASSWORD_STORE_DIR', '.password-store'], ['XDG_CACHE_HOME', '.cache'], ['HF_HOME', '.cache/huggingface'],
];

/** Variables that name one file. KUBECONFIG names a list of them. */
const MOVED_FILES: [variable: string, name: string][] = [
  ['AWS_SHARED_CREDENTIALS_FILE', '.aws'], ['AWS_CONFIG_FILE', '.aws'], ['NPM_CONFIG_USERCONFIG', '.npmrc'],
  ['npm_config_userconfig', '.npmrc'], ['PIP_CONFIG_FILE', '.config/pip'], ['NETRC', '.netrc'], ['PGPASSFILE', '.pgpass'],
  ['TF_CLI_CONFIG_FILE', '.terraform.d/credentials.tfrc.json'], ['KUBECONFIG', '.kube'], ['RCLONE_CONFIG', '.config/rclone'],
  ['REGISTRY_AUTH_FILE', '.config/containers/auth.json'], ['HF_TOKEN_PATH', '.cache/huggingface/token'],
];

/** Sockets that control the machine's containers. /var/run is usually a link to /run, and then each counts once. */
const CONTROL_SOCKETS = ['/run', '/var/run'].flatMap((run) => ['docker.sock', 'containerd', 'podman'].map((name) => `${run}/${name}`));

const isInside = (path: string, folder: string): boolean => folder === '/' || path === folder || path.startsWith(`${folder}/`);
const normal = (path: string): string => posix.normalize(path).replace(/(?<=.)\/+$/, '');

/** The places these variables have moved secrets to. A value that is not a full path says nothing. Pure: no I/O. */
export function movedSecrets(env: NodeJS.ProcessEnv, home: string): MovedSecret[] {
  const moved: MovedSecret[] = [];
  const add = (path: string, name: string): void => {
    // Hiding the home folder, or a folder that holds it, would hide everything.
    if (!isInside(normal(home), normal(path))) moved.push({ path: normal(path), name });
  };
  for (const [variable, folder] of MOVED_FOLDERS) {
    const value = env[variable];
    if (!value || !posix.isAbsolute(value)) continue;
    for (const name of HOME_SECRETS) if (isInside(name, folder)) add(posix.join(value, name.slice(folder.length)), name);
  }
  for (const [variable, name] of MOVED_FILES) {
    const value = env[variable] ?? '';
    for (const path of variable === 'KUBECONFIG' ? value.split(':') : [value]) if (posix.isAbsolute(path)) add(path, name);
  }
  // The Hugging Face tool keeps its other sign-ins beside the token file, wherever that is.
  const token = env.HF_TOKEN_PATH ?? '';
  if (posix.isAbsolute(token)) add(posix.join(posix.dirname(token), 'stored_tokens'), '.cache/huggingface/stored_tokens');
  return moved;
}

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

/** Every path a secret may be at, with its name in HOME_SECRETS where it has one. The moved ones come first. */
function secretPaths(machine: SandboxMachine): { path: string; name?: string; moved?: boolean }[] {
  const extra = (machine.extraSecrets ?? []).map((path) => {
    if (posix.isAbsolute(path)) return normal(path);
    // Refused rather than skipped: a secret that is skipped is a secret the run can read.
    throw new SandboxError(
      'sandbox_folder_refused',
      `cannot hide "${path}": not an absolute path`,
      'The AI was not started, because one of the private files on this machine could not be kept from it.',
    );
  });
  return [
    ...(machine.moved ?? []).filter(({ path }) => posix.isAbsolute(path)).map(({ path, name }) => ({ path: normal(path), name, moved: true })),
    // After the moved ones: at a place named twice the last rule holds, and the usual name's stand-in is the one that fits.
    ...HOME_SECRETS.map((name) => ({ path: posix.join(normal(machine.home), name), name })),
    ...extra.map((path) => ({ path })),
  ];
}

/** The exact arguments for bwrap, without the command. Pure: no I/O. */
export function bwrapArgv(access: Access, machine: SandboxMachine): string[] {
  const binds = new Map<string, '--bind' | '--ro-bind'>();
  const writable = [...(access.mode === 'write' ? access.writable : []), ...(machine.extraWritable ?? [])];
  for (const path of writable) binds.set(checked(path, machine, true), '--bind');
  // Set last, so a folder named both ways stays read-only.
  for (const path of machine.extraReadonly ?? []) binds.set(checked(path, machine, false), '--ro-bind');
  const placed = (machine.placed ?? []).map((p) => ({ from: checked(p.from, machine, p.writable), to: checked(p.to, machine, p.writable), writable: p.writable }));

  const leadsTo = (path: string): string => machine.found?.[path]?.at ?? path;
  // What the run was given by name stays visible, such as a provider's own sign-in folder.
  const given = new Set([...(machine.extraWritable ?? []), ...(machine.extraReadonly ?? [])].map((path) => leadsTo(normal(path))));
  const hides = new Map<string, string[]>();
  const hide = (at: string, folder: boolean, cover = '/dev/null'): void => {
    // A link to /dev/null holds nothing, and covering the device would break it for the whole run.
    if (given.has(at) || isInside(at, '/dev')) return;
    hides.set(at, folder ? ['--tmpfs', at] : ['--ro-bind', cover, at]);
  };
  for (const path of machine.hidden ?? []) hide(leadsTo(path), machine.found?.[path]?.folder ?? true);
  const homes = [normal(machine.home), leadsTo(normal(machine.home))];
  for (const { path, name, moved } of secretPaths(machine)) {
    const secret = machine.found?.[path];
    // A moved place can be a link to the home folder or to a folder that holds it.
    if (!secret || (moved && homes.some((home) => isInside(home, secret.at)))) continue;
    const standIn = name ? STAND_INS[name] : undefined;
    // A stand-in that is not on the disk is not used: the secret is covered all the same.
    hide(secret.at, secret.folder, standIn && machine.found?.[standIn]?.folder === false ? standIn : undefined);
  }

  // One list, ordered by where each leads: a folder comes before what is inside it, so the inner rule is the one that
  // holds. A given folder therefore cannot show a secret again, and a given folder inside a hidden one is put back.
  // At the same place read-only wins over writable, hiding wins over both, and what is placed there by name comes last.
  const mounts = [
    ...[...binds].map(([path, flag]) => ({ at: leadsTo(path), rank: flag === '--bind' ? 0 : 1, args: [flag, path, path] })),
    ...[...hides].map(([at, args]) => ({ at, rank: 2, args })),
    ...placed.map((p) => ({ at: p.to, rank: 3, args: [p.writable ? '--bind' : '--ro-bind', p.from, p.to] })),
  ].sort((a, b) => (a.at === b.at ? a.rank - b.rank : a.at < b.at ? -1 : 1));
  return [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--tmpfs', '/run/user',
    ...mounts.flatMap((mount) => mount.args),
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
  // A socket answers without a network and through a read-only mount, so the system's message bus and the container
  // sockets are hidden. Only where they exist: bwrap cannot make a folder on the read-only system.
  hidden: ['/run/dbus', ...CONTROL_SOCKETS].filter((path) => existsSync(path)),
  moved: movedSecrets(process.env, homedir()),
});

/** What is on the disk at each of these paths. Paths with nothing there are left out. */
function look(paths: string[]): Record<string, Found> {
  const found: Record<string, Found> = {};
  for (const path of paths) {
    try {
      const at = realpathSync(path);
      found[path] = { at, folder: statSync(at).isDirectory() };
    } catch { /* nothing there, or not reachable by this user and so not by the run either */ }
  }
  return found;
}

/** The folder a link leads to, or the path itself when there is nothing there yet. */
function target(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * The reason without any folder or program path: the log line and the screen must not carry the owner's home folder.
 * The home folder goes first, then every run of non-space characters that starts with / or ~/ and follows a space, a
 * quote, ( [ = , : or ; (a trailing colon or a quote is not part of it). So does what follows the home folder, whose
 * names would otherwise stay. Error codes and words stay.
 */
function pathFree(reason: string, home: string): string {
  const folder = home.replace(/\/+$/, '');
  const named = folder.length > 1 ? reason.split(folder).join('<path>') : reason;
  return named.replace(/(?<![^\s"'`(\[=,:;])(?:<path>\/|~\/|\/)[^\s"'`]*/g, (run) => {
    const colons = run.match(/:+$/)?.[0] ?? '';
    return `<path>${colons}`;
  });
}

interface Probe { ok: boolean; why: string; /** bwrap was seen to report the exit code of a command it started. */ reports?: boolean }

/** Whether a sandbox can be started here, and if not, why (technical). */
function probe(check: SandboxCheck): Probe {
  const platform = check.platform ?? process.platform;
  if (platform !== 'linux') return { ok: false, why: `no sandbox on ${platform}` };
  if (check.available) return check.available() ? { ok: true, why: '' } : { ok: false, why: 'bubblewrap (bwrap) is not available' };
  // Start a real one: the program can be installed on a machine that does not let it make a sandbox.
  // Nothing is hidden here. A hide that fails must stop a run, not count as "no sandbox" and let it start directly.
  const args = bwrapArgv({ mode: 'read', writable: [], tools: [], network: false }, { ...thisMachine(), hidden: [] });
  const start = (more: string[]) => spawnSync(findProgram(check.bwrap ?? 'bwrap'), [...args, ...more, '--', process.execPath, '--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  let run = start(['--json-status-fd', '3']);
  if (run.status === 0) return { ok: true, why: '', reports: EXIT_REPORT.test(String(run.output?.[3] ?? '')) };
  // A bwrap too old to know that option can still make a sandbox.
  if (!run.error) run = start([]);
  if (run.status === 0) return { ok: true, why: '' };
  const reason = run.error?.message ?? run.stderr.trim().split('\n')[0];
  const home = check.home ?? homedir();
  return { ok: false, why: `bubblewrap (bwrap) cannot start a sandbox: ${pathFree(reason || `ended by ${run.signal ?? run.status}`, home)}` };
}

/** Which of the two this machine does, for the screen that shows it. */
export function sandboxStatus(check: SandboxCheck = {}): SandboxStatus {
  return statusOf(probe(check), check);
}

function statusOf({ ok, why }: Probe, check: SandboxCheck): SandboxStatus {
  const linux = (check.platform ?? process.platform) === 'linux';
  // Linux refuses only without the owner's permission; with it, and on other systems, processes start directly.
  const refuses = linux && !check.allowUnsandboxed;
  return ok
    ? {
        code: 'sandbox_on',
        sandboxed: true,
        tech: 'bubblewrap sandbox: read-only system, private /tmp, only the listed folders writable, keys, sign-ins and container sockets hidden, no network unless the run allows it',
        plain: 'On this machine the AI can change only the folders its work needs. The rest is closed to changes.',
      }
    : {
        code: 'sandbox_off',
        sandboxed: false,
        tech: refuses
          ? `no sandbox (${why}): builds, checks and reading runs that start a process are refused; a provider that starts no process still works`
          : `no sandbox (${why}): ${linux ? 'allowed by the owner, ' : ''}processes start directly`,
        plain: refuses
          ? 'This machine cannot keep the AI inside the project folder, so nothing is built or tested here, and a review that needs the internet is refused. Ask whoever looks after the machine to set that up.'
          : 'On this machine nothing keeps the AI inside the project folder, so only its own permissions limit it.',
      };
}

/**
 * The Spawner for one run. Throws a SandboxError for a folder that must not be opened, and on Linux when a run that
 * changes files cannot be sandboxed. A reading run with network that cannot be sandboxed could read the owner's keys
 * and send them out, so on Linux its Spawner throws that error when asked to start anything: a provider that starts no
 * process can still do the work. allowUnsandboxed lifts both refusals.
 */
export function createSandboxSpawner(access: Access, options: SandboxOptions = {}): Spawner {
  return spawnerWithStatus(access, options).spawn;
}

/** The same Spawner, with the status of the one check that chose it, so a log line cannot disagree with the run. */
export function spawnerWithStatus(access: Access, options: SandboxOptions = {}): { spawn: Spawner; status: SandboxStatus } {
  const found = probe(options);
  const status = statusOf(found, options);
  return { spawn: chooseSpawner(access, options, found), status };
}

function chooseSpawner(access: Access, options: SandboxOptions, found: Probe): Spawner {
  if (!found.ok) {
    if ((options.platform ?? process.platform) !== 'linux' || options.allowUnsandboxed) return passThroughSpawner;
    if (access.mode === 'write' && options.checks) {
      throw new SandboxError(
        'sandbox_missing',
        `refusing to run checks unsandboxed: ${found.why}`,
        'The tests were not run, because this machine cannot keep them inside the project folder. Ask whoever looks after the machine to set that up.',
      );
    }
    if (access.mode === 'write') {
      throw new SandboxError(
        'sandbox_missing',
        `refusing to run a write job unsandboxed: ${found.why}`,
        'The AI was not started, because this machine cannot keep it inside the project folder. Ask whoever looks after the machine to set that up.',
      );
    }
    if (!access.network) return passThroughSpawner;
    return () => {
      throw new SandboxError(
        'sandbox_missing',
        `refusing to start a reading run with network unsandboxed, it could read keys and sign-ins and send them out: ${found.why}`,
        'The AI was not started, because this machine cannot keep private files from it. Ask whoever looks after the machine to set that up.',
      );
    };
  }

  const own = thisMachine();
  // The runner's variables are about its own user's home folder, and say nothing about another one.
  const otherHome = options.home !== undefined && normal(options.home) !== normal(own.home);
  const machine: SandboxMachine = { ...own, ...options, moved: options.moved ?? (otherHome ? [] : own.moved) };
  const given = [...access.writable, ...(machine.extraWritable ?? []), ...(machine.extraReadonly ?? [])].map(normal);
  machine.found = { ...look([...secretPaths(machine).map(({ path }) => path), normal(machine.home), ...Object.values(STAND_INS), ...(machine.hidden ?? []), ...given]), ...options.found };
  const argv = bwrapArgv(access, machine); // refuses bad folders now, not at the first start
  // That check reads names only, and a link can lead to a folder that must not be opened: check where they lead too.
  bwrapArgv({ ...access, writable: access.writable.map(target) }, {
    ...machine, home: target(machine.home), extraWritable: machine.extraWritable?.map(target), extraReadonly: machine.extraReadonly?.map(target),
    placed: machine.placed?.map((p) => ({ ...p, from: target(p.from), to: target(p.to) })),
  });
  const program = findProgram(options.bwrap ?? 'bwrap');
  const bound = [...(access.mode === 'write' ? access.writable : []), ...(machine.extraWritable ?? []), ...(machine.extraReadonly ?? [])].map(normal);

  return (command, args, spawnOptions: StartReportOptions) => {
    const { cwd, stdio } = spawnOptions;
    const folder = normal(posix.resolve(typeof cwd === 'object' ? fileURLToPath(cwd.href) : (cwd ?? process.cwd())));
    // A working folder under /tmp is hidden by the private /tmp, so it is put back, read-only.
    const hidden = folder.startsWith('/tmp/') && !bound.some((path) => isInside(folder, path));
    const late = [...(hidden ? [folder] : []), ...(options.lateReadonly?.() ?? [])];
    const full = late.length
      ? bwrapArgv(access, { ...machine, extraReadonly: [...(machine.extraReadonly ?? []), ...late], found: { ...look(late), ...machine.found } })
      : argv;
    // shell: false, or Node would hand the whole line to a shell outside the sandbox.
    const env = { ...gitEnv(), ...(spawnOptions.env ?? process.env) };
    const started = { ...spawnOptions, env, shell: false };
    if (spawnOptions.reportStart && found.reports && Array.isArray(stdio)) return spawnReporting(program, full, [command, ...args], { ...started, stdio }, machine.home);
    return spawn(program, [...full, '--', command, ...args], started);
  };
}
