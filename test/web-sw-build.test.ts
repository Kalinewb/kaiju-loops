// web/sw-build.ts stamps each build's version and file list into sw.js: a changed built file gives a new version, and the stamped worker (run in node:vm) keeps the built files for offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { shellFiles, stampBuiltServiceWorker, stampServiceWorker } from '../web/sw-build.ts';

const source = readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8');
const BUILD_LINE = "const BUILD = 'dev';";
const ASSETS_LINE = 'const BUILD_ASSETS = [];';
const ORIGIN = 'https://vib.test';

type BuiltFile = { path: string; bytes: Uint8Array };
const file = (path: string, text: string): BuiltFile => ({ path, bytes: Buffer.from(text) });
const build: BuiltFile[] = [
  file('index.html', '<p>app</p>'),
  file('assets/app.js', 'let a = 1;'),
  file('assets/app.css', 'a {}'),
  file('icon.svg', '<svg/>'),
  file('api/now', '{}'),
];

/** The version written into a stamped worker. */
function versionOf(stamped: string): string {
  const found = /^const BUILD = "([^"]+)";$/m.exec(stamped);
  assert.ok(found, 'the stamped worker names a version');
  return found[1];
}
const versionFor = (files: BuiltFile[]) => versionOf(stampServiceWorker(source, files));
const withFile = (path: string, text: string) => build.map((f) => (f.path === path ? file(path, text) : f));

test('the offline file list drops the worker, page, manifest, source maps, licence texts and /api/, and is sorted', () => {
  const given = [
    'sw.js',
    'index.html',
    'manifest.webmanifest',
    'assets/app.js.map',
    'assets/app.LICENSE.txt',
    'robots.txt',
    'api/now',
    '/api/loops',
    'icon.svg',
    '//favicon.ico',
    '/assets/app.js',
    'assets/app.css',
  ];
  assert.deepEqual(shellFiles(given), ['/assets/app.css', '/assets/app.js', '/favicon.ico', '/icon.svg']);
});

test('stamping the real sw.js fills in both marker lines', () => {
  const stamped = stampServiceWorker(source, build);
  assert.ok(!stamped.includes(BUILD_LINE), 'the version line was filled in');
  assert.ok(!stamped.includes(ASSETS_LINE), 'the file list line was filled in');
});

test('the version depends on every file path and byte, not on the order of the files', () => {
  const version = versionFor(build);
  assert.equal(versionFor([...build].reverse()), version);
  assert.notEqual(versionFor(withFile('assets/app.js', 'let a = 2;')), version, 'one byte of a listed file');
  assert.notEqual(versionFor(withFile('index.html', '<p>apq</p>')), version, 'one byte of the page');
  const renamed = build.map((f) => (f.path === 'assets/app.js' ? { ...f, path: 'assets/app2.js' } : f));
  assert.notEqual(versionFor(renamed), version, 'only a path');
});

test('a sw.js without either marker line stops the build with an error that names it', () => {
  for (const line of [BUILD_LINE, ASSETS_LINE]) {
    assert.ok(source.includes(line), `sw.js has ${line}`);
    assert.throws(() => stampServiceWorker(source.replace(line, ''), build), /sw\.js/, `without ${line}`);
  }
});

type Res = { from: string };
type Request = { method: string; url: string; mode: string };

/** Runs a stamped worker once; `stores` is what the caches hold, by cache name and then path. */
function load(script: string, stores = new Map<string, Map<string, Res>>()) {
  const fetched: Request[] = [];
  const handlers: Record<string, (event: unknown) => void> = {};
  const caches = {
    open: async (name: string) => ({
      addAll: async (paths: string[]) => {
        const store = stores.get(name) ?? new Map<string, Res>();
        for (const path of paths) store.set(path, { from: `${name} ${path}` });
        stores.set(name, store);
      },
    }),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (path: string, options: { cacheName: string }) => stores.get(options.cacheName)?.get(path),
  };
  const self = {
    addEventListener: (type: string, handler: (event: unknown) => void) => { handlers[type] = handler; },
    location: { origin: ORIGIN },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const fetch = async (req: Request) => {
    fetched.push(req);
    return { from: 'network' };
  };
  runInNewContext(script, { self, caches, fetch, URL });

  async function lifecycle(type: 'install' | 'activate') {
    const waited: Promise<unknown>[] = [];
    handlers[type]({ waitUntil: (p: Promise<unknown>) => { waited.push(p); } });
    assert.equal(waited.length, 1, `${type} calls waitUntil once`);
    await waited[0];
  }

  /** Fires a GET that is not a page; undefined when the worker left it to the browser. */
  function get(path: string): Promise<Res> | undefined {
    let answer: Promise<Res> | undefined;
    handlers.fetch({
      request: { method: 'GET', mode: 'cors', url: new URL(path, ORIGIN).href },
      respondWith: (p: Promise<Res>) => { answer = p; },
    });
    return answer;
  }

  return { stores, fetched, lifecycle, get };
}

test('the stamped worker saves every listed file and answers it offline, but never /api/', async () => {
  const stamped = stampServiceWorker(source, build);
  const cache = `vibmngr-shell-${versionOf(stamped)}`;
  const sw = load(stamped);
  await sw.lifecycle('install');
  assert.deepEqual([...sw.stores.keys()], [cache]);
  assert.deepEqual([...sw.stores.get(cache)!.keys()], ['/', '/assets/app.css', '/assets/app.js', '/icon.svg']);

  for (const path of ['/assets/app.css', '/assets/app.js', '/icon.svg']) {
    assert.deepEqual(await sw.get(path), { from: `${cache} ${path}` });
  }
  assert.equal(sw.get('/api/now'), undefined);
  assert.equal(sw.fetched.length, 0);
});

test("the next build's worker deletes the previous version's cache", async () => {
  const before = stampServiceWorker(source, build);
  const after = stampServiceWorker(source, withFile('assets/app.js', 'let a = 2;'));
  const previous = load(before);
  await previous.lifecycle('install');
  const next = load(after, previous.stores);
  await next.lifecycle('install');
  await next.lifecycle('activate');
  assert.deepEqual([...next.stores.keys()], [`vibmngr-shell-${versionOf(after)}`]);
});

test('stamping a built folder rewrites sw.js in place and changes no other file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-sw-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const others = { 'index.html': '<p>app</p>', 'assets/app.js': 'let a = 1;' };
  for (const [path, text] of Object.entries({ ...others, 'sw.js': source })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const listing = () => (readdirSync(dir, { recursive: true }) as string[]).sort();
  const before = listing();

  stampBuiltServiceWorker(dir);

  const stamped = readFileSync(join(dir, 'sw.js'), 'utf8');
  // The version covers the other files only, under their paths from the built folder.
  assert.equal(stamped, stampServiceWorker(source, Object.entries(others).map(([path, text]) => file(path, text))));
  assert.match(stamped, /^const BUILD_ASSETS = \["\/assets\/app\.js"\];$/m);
  assert.deepEqual(listing(), before);
  for (const [path, text] of Object.entries(others)) assert.equal(readFileSync(join(dir, path), 'utf8'), text, path);
});
