// The files that say which packages a project needs and where they come from. A change that touches one of them adds or
// changes packages: they are installed again and the reviewer is told. This is the one list; add to it here. Pure: no I/O.

/** Matched by file name, in any folder. */
const NAMES = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb',
  '.npmrc', '.yarnrc', '.yarnrc.yml', 'deno.json', 'deno.jsonc', 'deno.lock',
  'pyproject.toml', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock', 'setup.py', 'setup.cfg', 'environment.yml',
  'go.mod', 'go.sum', 'go.work', 'go.work.sum',
  'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock', 'mix.exs', 'mix.lock', 'pubspec.yaml', 'pubspec.lock',
  'Package.swift', 'Package.resolved', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.lockfile',
  'packages.config', 'packages.lock.json', 'Directory.Packages.props',
]);
const PATTERNS = [/(?:^|\/)requirements[^/]*\.txt$/i, /(?:^|\/)requirements\/[^/]+\.txt$/i, /(?:^|\/)constraints[^/]*\.txt$/i, /(?:^|\/)Cargo\.[^/]+$/, /\.gemspec$/];

export function isPackageFile(path: string): boolean {
  return NAMES.has(path.slice(path.lastIndexOf('/') + 1)) || PATTERNS.some((p) => p.test(path));
}
