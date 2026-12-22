import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Access } from '../runner/adapters/types.ts';
import { createSandboxSpawner, movedSecrets } from '../runner/sandbox.ts';
import type { SandboxOptions } from '../runner/sandbox.ts';

const access = (over: Partial<Access> = {}): Access => ({ mode: 'read', writable: [], tools: [], network: false, ...over });
const scripted = { skip: process.platform === 'win32' && 'the stand-in is a script run as a program, and links need rights there' };
const standIn = (file: string): string => fileURLToPath(new URL(`../runner/stand-ins/${file}`, import.meta.url));

/** A folder of its own under the temporary folder, with no links in its path. */
async function folder(t: TestContext): Promise<string> {
  const path = await realpath(await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'vibmngr-moved-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function plant(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'planted-fake-value\n');
}

function ended(child: ChildProcess): Promise<string> {
  let out = '';
  child.stdout?.on('data', (chunk) => { out += chunk; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', () => resolve(out));
  });
}

/** The arguments the Spawner really passes, taken from a stand-in for bwrap, so no sandbox is needed. */
async function argsFor(t: TestContext, given: Access, options: SandboxOptions): Promise<string[]> {
  const bwrap = join(await folder(t), 'stand-in');
  await writeFile(bwrap, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`);
  await chmod(bwrap, 0o755);
  const spawner = createSandboxSpawner(given, { uid: 1234, platform: 'linux', available: () => true, bwrap, ...options });
  const args = JSON.parse(await ended(spawner('tool', [], { cwd: '/', stdio: 'pipe' }))) as string[];
  return args.slice(0, args.indexOf('--'));
}

/** The options a runner with this environment would make for this home folder. */
const withEnv = (home: string, env: NodeJS.ProcessEnv): SandboxOptions => ({ home, moved: movedSecrets(env, home) });

const position = (args: string[], words: string[]): number => args.findIndex((_, i) => words.every((word, j) => args[i + j] === word));
const has = (args: string[], words: string[]): boolean => position(args, words) >= 0;
const emptied = (path: string): string[] => ['--tmpfs', path];
const blanked = (path: string): string[] => ['--ro-bind', '/dev/null', path];
const covered = (path: string, file?: string): string[] => (file ? ['--ro-bind', standIn(file), path] : blanked(path));

/**
 * Variable, what is planted under its value ('' for the value itself), whether that is a folder, the stand-in that
 * covers it, and the usual place under the home folder. A single file variable's value is the planted file.
 */
type Case = [variable: string, under: string, isFolder: boolean, file: string | undefined, usual: string];
const CASES: Case[] = [
  ['XDG_CONFIG_HOME', 'gh', true, undefined, '.config/gh'],
  ['XDG_CONFIG_HOME', 'git/credentials', false, undefined, '.config/git/credentials'],
  ['XDG_CONFIG_HOME', 'composer/auth.json', false, 'empty.json', '.config/composer/auth.json'],
  ['XDG_DATA_HOME', 'keyrings', true, undefined, '.local/share/keyrings'],
  ['XDG_DATA_HOME', 'gem/credentials', false, undefined, '.local/share/gem/credentials'],
  ['CARGO_HOME', 'credentials', false, undefined, '.cargo/credentials'],
  ['CARGO_HOME', 'credentials.toml', false, undefined, '.cargo/credentials.toml'],
  ['GRADLE_USER_HOME', 'gradle.properties', false, undefined, '.gradle/gradle.properties'],
  ['COMPOSER_HOME', 'auth.json', false, 'empty.json', '.composer/auth.json'],
  ['DOCKER_CONFIG', 'config.json', false, 'empty.json', '.docker/config.json'],
  ['CODEX_HOME', '', true, undefined, '.codex'],
  ['GNUPGHOME', '', true, undefined, '.gnupg'],
  ['AZURE_CONFIG_DIR', '', true, undefined, '.azure'],
  ['CLOUDSDK_CONFIG', '', true, undefined, '.config/gcloud'],
  ['GH_CONFIG_DIR', '', true, undefined, '.config/gh'],
  ['PASSWORD_STORE_DIR', '', true, undefined, '.password-store'],
  ['AWS_SHARED_CREDENTIALS_FILE', '', false, undefined, '.aws/credentials'],
  ['AWS_CONFIG_FILE', '', false, undefined, '.aws/config'],
  ['NPM_CONFIG_USERCONFIG', '', false, undefined, '.npmrc'],
  ['npm_config_userconfig', '', false, undefined, '.npmrc'],
  ['PIP_CONFIG_FILE', '', false, undefined, '.config/pip/pip.conf'],
  ['NETRC', '', false, undefined, '.netrc'],
  ['PGPASSFILE', '', false, undefined, '.pgpass'],
  ['TF_CLI_CONFIG_FILE', '', false, 'empty.json', '.terraform.d/credentials.tfrc.json'],
  ['KUBECONFIG', '', false, undefined, '.kube/config'],
];
/** Where the whole usual folder is hidden, not the file in it. */
const USUAL_FOLDERS = ['.aws', '.config/pip', '.kube'];
const VARIABLES = [...new Set(CASES.map(([variable]) => variable))];

test('each variable\'s place is hidden, and the usual place too', scripted, async (t) => {
  for (const [variable, under, isFolder, file, usual] of CASES) {
    const base = await folder(t);
    const home = join(base, 'home');
    const value = join(base, 'moved');
    const place = join(value, under);
    const wholeUsual = USUAL_FOLDERS.find((name) => usual.startsWith(`${name}/`));
    const usualIsFolder = isFolder || wholeUsual !== undefined;
    await plant(isFolder ? join(place, 'key') : place);
    await plant(join(home, usual, isFolder ? 'key' : ''));
    const args = await argsFor(t, access(), withEnv(home, { [variable]: value }));
    assert.ok(has(args, isFolder ? emptied(place) : covered(place, file)), `${variable} ${under}`);
    const at = join(home, wholeUsual ?? usual);
    assert.ok(has(args, usualIsFolder ? emptied(at) : covered(at, file)), `${variable} usual ${usual}`);
  }
});

test('every file in KUBECONFIG is covered', scripted, async (t) => {
  const base = await folder(t);
  const files = [join(base, 'one'), join(base, 'two')];
  for (const path of files) await plant(path);
  const args = await argsFor(t, access(), withEnv(join(base, 'home'), { KUBECONFIG: files.join(':') }));
  for (const path of files) assert.ok(has(args, blanked(path)), path);
});

test('empty, relative, too wide and missing places add nothing', scripted, async (t) => {
  const base = await folder(t);
  const home = join(base, 'home');
  await plant(join(home, '.netrc'));
  const usual = await argsFor(t, access(), { home, moved: [] });
  for (const value of ['', 'relative/place', '/', home, base, `${home}/`, join(base, 'not-there')]) {
    const env = Object.fromEntries(VARIABLES.map((variable) => [variable, value]));
    assert.deepEqual(await argsFor(t, access(), withEnv(home, env)), usual, value);
  }
  for (const value of ['', 'relative/place', '/', home, base]) {
    assert.deepEqual(movedSecrets({ GNUPGHOME: value, NETRC: value }, home), [], value);
  }
});

test('a moved place that leads to the home folder or above it is left alone', scripted, async (t) => {
  const base = await folder(t);
  const home = join(base, 'home');
  await mkdir(home);
  await symlink(home, join(base, 'to-home'));
  await symlink('/', join(base, 'to-root'));
  const usual = await argsFor(t, access(), { home, moved: [] });
  const args = await argsFor(t, access(), withEnv(home, { GNUPGHOME: join(base, 'to-home'), GH_CONFIG_DIR: join(base, 'to-root') }));
  assert.deepEqual(args, usual);
});

test('a linked moved place is covered where it leads', scripted, async (t) => {
  const base = await folder(t);
  await plant(join(base, 'vault', 'netrc'));
  await plant(join(base, 'vault', 'gpg', 'key'));
  await symlink(join(base, 'vault', 'netrc'), join(base, 'netrc'));
  await symlink(join(base, 'vault', 'gpg'), join(base, 'gpg'));
  const args = await argsFor(t, access(), withEnv(join(base, 'home'), { NETRC: join(base, 'netrc'), GNUPGHOME: join(base, 'gpg') }));
  assert.ok(has(args, blanked(join(base, 'vault', 'netrc'))));
  assert.ok(has(args, emptied(join(base, 'vault', 'gpg'))));
  assert.ok(!args.includes(join(base, 'netrc')) && !args.includes(join(base, 'gpg')));
});

test('a moved file whose name has a stand-in gets it', scripted, async (t) => {
  const base = await folder(t);
  await plant(join(base, 'docker', 'config.json'));
  await plant(join(base, 'terraform.rc'));
  const env = { DOCKER_CONFIG: join(base, 'docker'), TF_CLI_CONFIG_FILE: join(base, 'terraform.rc') };
  const args = await argsFor(t, access(), withEnv(join(base, 'home'), env));
  assert.ok(has(args, covered(join(base, 'docker', 'config.json'), 'empty.json')));
  assert.ok(has(args, covered(join(base, 'terraform.rc'), 'empty.json')));
});

test('a moved place inside a given folder is hidden after it is bound, and one given by name is not hidden', scripted, async (t) => {
  const base = await folder(t);
  const given = join(base, 'given');
  const gh = join(given, 'gh');
  await plant(join(gh, 'key'));
  const options = withEnv(join(base, 'home'), { GH_CONFIG_DIR: gh });
  const inside = await argsFor(t, access(), { ...options, extraReadonly: [given] });
  const bound = position(inside, ['--ro-bind', given, given]);
  assert.ok(bound >= 0);
  assert.ok(position(inside, emptied(gh)) > bound);
  const named = await argsFor(t, access(), { ...options, extraReadonly: [gh] });
  assert.ok(has(named, ['--ro-bind', gh, gh]));
  assert.ok(!has(named, emptied(gh)));
});

test('the runner\'s own variables count only for its own home folder', scripted, async (t) => {
  const base = await folder(t);
  const gh = join(base, 'config', 'gh');
  await plant(join(gh, 'key'));
  const before = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  });
  process.env.XDG_CONFIG_HOME = join(base, 'config');
  assert.ok(has(await argsFor(t, access(), {}), emptied(gh)));
  assert.ok(has(await argsFor(t, access(), { home: homedir() }), emptied(gh)));
  assert.ok(!(await argsFor(t, access(), { home: join(base, 'home') })).includes(gh));
});

test('an empty environment moves nothing', () => {
  assert.deepEqual(movedSecrets({}, '/home/ada'), []);
});
