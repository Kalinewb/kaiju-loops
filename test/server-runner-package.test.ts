import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import { setup } from './helpers/server.ts';
import { isExcluded, runnerPackageRoute } from '../server/routes/runner-package.ts';

/** Saves the body in $TMPDIR, lists it with the system tar and returns the paths in it. */
function listing(bytes: Buffer): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-pkg-list-'));
  try {
    const file = join(dir, 'pkg.tgz');
    writeFileSync(file, bytes);
    return execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const put = (root: string, rel: string, text = 'x') => {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

// A copy of the tree with a decoy of every excluded kind, at the top and inside runner/ and shared/.
const KEPT = ['package.json', 'runner/index.ts', 'runner/adapters/fake.ts', 'shared/words.ts', 'runner/.gitignore-not-git.ts'];
const DECOYS = [
  'node_modules/dep/index.js', 'test/a.test.ts', 'dist/app.js', '.git/config', '.env', 'data/vibmngr.db', 'secret.sqlite', 'package.json-wal',
  'runner/x.sqlite', 'runner/x.sqlite3', 'runner/x.db', 'runner/x.db-wal', 'runner/x.db-shm', 'runner/y-wal', 'runner/y-shm', 'runner/y-journal',
  'shared/.env', 'runner/.env.local', 'runner/prod.env', 'shared/.ENV', 'runner/key.pem', 'shared/server.key',
  'runner/node_modules/a/b.js', 'shared/node_modules/c.js', 'runner/test/t.ts', 'shared/test/t.ts', 'runner/dist/d.js', 'shared/dist/d.js',
  'runner/.git/config', 'shared/.git/HEAD', 'runner/data/x.json', 'shared/data/vibmngr.db', 'runner/adapters/data/x.txt', 'runner/Node_Modules/x.js',
];
const NOT_ASKED_FOR = ['README.md', 'server/app.ts', 'web/src/x.tsx', 'docs/PRODUCT.md', 'install/runner-install.sh', 'package-lock.json'];

function fakeTree(): string {
  const root = mkdtempSync(join(tmpdir(), 'vibmngr-pkg-tree-'));
  for (const f of [...KEPT, ...DECOYS, ...NOT_ASKED_FOR]) put(root, f);
  symlinkSync('/etc/hostname', join(root, 'runner/a-link'));
  return root;
}

const withTree = (t: test.TestContext) => {
  const root = fakeTree();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = new Hono();
  runnerPackageRoute(app as any, undefined, { root });
  return { root, app };
};

test('the package holds runner/, shared/ and package.json and none of the excluded kinds', async (t) => {
  const { app } = withTree(t);
  const res = await app.request('/runner-package.tgz');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  const paths = listing(Buffer.from(await res.arrayBuffer()));
  const files = paths.filter((p) => !p.endsWith('/'));
  assert.deepEqual(files.sort(), ['package.json', 'runner/.gitignore-not-git.ts', 'runner/adapters/fake.ts', 'runner/index.ts', 'shared/words.ts']);
  assert.ok(paths.some((p) => p.startsWith('runner/')) && paths.some((p) => p.startsWith('shared/')));
  for (const bad of [...DECOYS, ...NOT_ASKED_FOR, 'runner/a-link']) {
    assert.ok(!paths.includes(bad) && !paths.some((p) => p.startsWith(bad + '/')), `${bad} must not be in the package`);
  }
});

test('every excluded kind is refused by the exported check, and the kept files are not', () => {
  for (const bad of DECOYS) assert.equal(isExcluded(bad), true, bad);
  for (const ok of KEPT) assert.equal(isExcluded(ok), false, ok);
  assert.equal(isExcluded('runner\\x.sqlite'), true);
});

test('a file name that looks like an option is packed as a file, not read as one', async (t) => {
  const { root, app } = withTree(t);
  put(root, 'runner/--checkpoint-action=exec=sh x.ts');
  put(root, 'runner/line\nbreak.ts');
  const paths = listing(Buffer.from(await (await app.request('/runner-package.tgz')).arrayBuffer()));
  assert.ok(paths.includes('runner/--checkpoint-action=exec=sh x.ts'));
});

test('HEAD answers 200 with the same headers and no body', async (t) => {
  const { app } = withTree(t);
  const get = await app.request('/runner-package.tgz');
  const head = await app.request('/runner-package.tgz', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'application/gzip');
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test('other methods are not served', async (t) => {
  const { app } = withTree(t);
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const res = await app.request('/runner-package.tgz', { method });
    assert.ok(res.status === 404 || res.status === 405, `${method} gave ${res.status}`);
  }
});

test('the package is kept until a file changes, then made again', async (t) => {
  const { root, app } = withTree(t);
  const first = Buffer.from(await (await app.request('/runner-package.tgz')).arrayBuffer());
  const again = Buffer.from(await (await app.request('/runner-package.tgz')).arrayBuffer());
  assert.ok(first.equals(again));
  put(root, 'runner/new-file.ts');
  const later = new Date(Date.now() + 5000);
  utimesSync(join(root, 'runner/new-file.ts'), later, later);
  const third = listing(Buffer.from(await (await app.request('/runner-package.tgz')).arrayBuffer()));
  assert.ok(third.includes('runner/new-file.ts'));
  // A decoy added later never gets in either.
  put(root, 'runner/late.sqlite');
  assert.ok(!listing(Buffer.from(await (await app.request('/runner-package.tgz')).arrayBuffer())).includes('runner/late.sqlite'));
});

test('a root without the runner answers 404 with one plain sentence and no path', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vibmngr-pkg-empty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = new Hono();
  runnerPackageRoute(app as any, undefined, { root });
  const res = await app.request('/runner-package.tgz');
  assert.equal(res.status, 404);
  const text = await res.text();
  assert.match(text, /runner package is not on this server/i);
  assert.ok(!text.includes(root));
});

test('the real server serves the real package with no login, and the API still asks for one', async (t) => {
  const s = setup(); t.after(s.close);
  const res = await s.raw('/runner-package.tgz'); // no cookie, no token
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  const paths = listing(Buffer.from(await res.arrayBuffer()));
  assert.ok(paths.includes('runner/'), 'runner/');
  assert.ok(paths.includes('shared/'), 'shared/');
  assert.ok(paths.includes('package.json'));
  assert.ok(paths.includes('runner/index.ts') && paths.includes('shared/words.ts'));
  for (const p of paths) {
    assert.ok(/^(runner|shared)\//.test(p) || p === 'package.json', `${p} is outside the allowed list`);
    assert.equal(isExcluded(p), false, p);
  }
  const head = await s.raw('/runner-package.tgz', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal((await s.raw('/api/machines')).status, 401);
});
