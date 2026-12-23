// The files that say which packages a project needs and where they come from. A change that touches one of them adds or
// changes packages: they are installed again and the reviewer is told. This is the one list; add to it here. Pure: no I/O.

/** Lock files that a tool generates, matched by file name. Each one is a package file too. */
const LOCKS = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock',
  'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum', 'go.work.sum',
  'Gemfile.lock', 'composer.lock', 'mix.lock', 'pubspec.lock', 'Package.resolved', 'gradle.lockfile', 'packages.lock.json',
]);
/** Matched by file name, in any folder. The lock files above are added to these. */
const NAMES = new Set([
  ...LOCKS,
  'package.json', 'pnpm-workspace.yaml', '.npmrc', '.yarnrc', '.yarnrc.yml', 'deno.json', 'deno.jsonc',
  'pyproject.toml', 'Pipfile', 'setup.py', 'setup.cfg', 'environment.yml', 'go.mod', 'go.work',
  'Gemfile', 'composer.json', 'mix.exs', 'pubspec.yaml',
  'Package.swift', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts',
  'packages.config', 'Directory.Packages.props',
]);
const PATTERNS = [/(?:^|\/)requirements[^/]*\.txt$/i, /(?:^|\/)requirements\/[^/]+\.txt$/i, /(?:^|\/)constraints[^/]*\.txt$/i, /(?:^|\/)Cargo\.[^/]+$/, /\.gemspec$/];

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export function isLockFile(path: string): boolean {
  return LOCKS.has(fileName(path));
}

export function isPackageFile(path: string): boolean {
  return NAMES.has(fileName(path)) || PATTERNS.some((p) => p.test(path));
}
