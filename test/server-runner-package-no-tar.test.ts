import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import { runnerPackageRoute } from '../server/routes/runner-package.ts';

const LONG = `runner/${'deep-folder-name/'.repeat(8)}file-with-a-long-path.ts`; // more than 100 characters
const FILES: Record<string, string> = {
  'package.json': '{"name":"x"}',
  'runner/index.ts': 'export {};\n',
  'shared/words.ts': 'a'.repeat(1500),
  'runner/empty.ts': '',
  [LONG]: 'long path contents\n',
};

function tree(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'vibmngr-pkg-notar-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

test('with no program on PATH the package is a gzip, with the same entries as the system tar reads', async (t) => {
  assert.ok(LONG.length > 100);
  const root = tree(t);
  const app = new Hono();
  runnerPackageRoute(app as any, undefined, { root });
  const oldPath = process.env.PATH;
  const empty = mkdtempSync(join(tmpdir(), 'vibmngr-empty-path-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  let res: Response;
  process.env.PATH = empty;
  try { res = await app.request('/runner-package.tgz'); } finally { process.env.PATH = oldPath; }
  assert.equal(res.status, 200);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes[0], 0x1f);
  assert.equal(bytes[1], 0x8b);

  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-pkg-notar-out-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'pkg.tgz');
  writeFileSync(file, bytes);
  const paths = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const folders = new Set<string>();
  for (const f of Object.keys(FILES)) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/') + '/');
  }
  assert.deepEqual(paths.sort(), [...Object.keys(FILES), ...folders].sort());
  assert.ok(paths.includes('runner/') && paths.includes('shared/'));

  const out = join(dir, 'out');
  mkdirSync(out);
  execFileSync('tar', ['-xzf', file, '-C', out, '--no-same-owner']);
  for (const rel of Object.keys(FILES)) assert.equal(readFileSync(join(out, rel), 'utf8'), FILES[rel], rel);
  const verbose = execFileSync('tar', ['-tvzf', file], { encoding: 'utf8' }).split('\n');
  assert.ok(verbose.some((l) => l.startsWith('-rw-r--r--') && l.endsWith('runner/index.ts')));
  assert.ok(verbose.some((l) => l.startsWith('drwxr-xr-x') && l.endsWith(' runner/')));
});

test('two calls with no file change return identical bytes, and a fresh route makes the same bytes', async (t) => {
  const root = tree(t);
  const app = new Hono();
  runnerPackageRoute(app as any, undefined, { root });
  const get = async (a: Hono) => Buffer.from(await (await a.request('/runner-package.tgz')).arrayBuffer());
  const first = await get(app);
  assert.ok((await get(app)).equals(first));
  const again = new Hono();
  runnerPackageRoute(again as any, undefined, { root });
  assert.ok((await get(again)).equals(first));
});

test('a path too long for the archive answers the plain sentence, not a crash', async (t) => {
  const root = tree(t);
  const rel = `runner/${'x'.repeat(120)}.ts`; // no "/" to cut at: a name over 100 characters
  writeFileSync(join(root, rel), 'x');
  const app = new Hono();
  runnerPackageRoute(app as any, undefined, { root });
  const res = await app.request('/runner-package.tgz');
  assert.equal(res.status, 500);
  assert.match(await res.text(), /could not be made just now/);
});
