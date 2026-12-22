// web/public/sw.js really runs here (node:vm), against a fake `self`, `caches` and `fetch`: the shell is saved per build, old builds' caches go, /api/ and other sites are never touched, pages come from the network first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8');

const ORIGIN = 'https://vib.test';
const CACHE = 'vibmngr-shell-dev';

type Req = { method: string; url: string; mode: string };
type Res = { status: number; from: string };
type Fetch = () => Promise<Res>;
type Handler = (event: unknown) => void;

/** Runs sw.js once. `saved` is what the caches already hold, by cache name and then path; `net` is how the server answers. */
function load({ saved = {}, net }: { saved?: Record<string, Record<string, Res>>; net?: Fetch } = {}) {
  const log: string[] = [];
  const fetched: Req[] = [];
  const handlers: Record<string, Handler> = {};
  const stores = new Map(Object.entries(saved).map(([name, entries]) => [name, new Map(Object.entries(entries))]));
  // Cache work takes a turn of the event loop, so a step that does not wait for it shows up in the log.
  const later = () => new Promise<void>((done) => setImmediate(done));
  const caches = {
    open: async (name: string) => {
      log.push(`open ${name}`);
      return {
        addAll: async (paths: string[]) => {
          await later();
          log.push(`addAll ${[...paths].join(' ')}`);
        },
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => {
      await later();
      log.push(`delete ${name}`);
      return stores.delete(name);
    },
    match: async (path: string, options: { cacheName: string }) => stores.get(options.cacheName)?.get(path),
  };
  const self = {
    addEventListener: (type: string, handler: Handler) => { handlers[type] = handler; },
    location: { origin: ORIGIN },
    skipWaiting: async () => { log.push('skipWaiting'); },
    clients: { claim: async () => { log.push('claim'); } },
  };
  const fetch = (req: Req) => {
    fetched.push(req);
    return net ? net() : Promise.reject(new Error('the test gave no network'));
  };
  runInNewContext(script, { self, caches, fetch, URL });

  /** Fires install or activate and waits for what the worker asked the browser to wait for. */
  async function lifecycle(type: 'install' | 'activate') {
    const waited: Promise<unknown>[] = [];
    handlers[type]({ waitUntil: (p: Promise<unknown>) => { waited.push(p); } });
    assert.equal(waited.length, 1, `${type} calls waitUntil once`);
    await waited[0];
  }

  /** Fires one fetch event; `answer` is undefined when the worker left the request to the browser. */
  function request(path: string, { method = 'GET', mode = 'cors' } = {}) {
    const req: Req = { method, mode, url: new URL(path, ORIGIN).href };
    const answers: Promise<Res>[] = [];
    handlers.fetch({ request: req, respondWith: (p: Promise<Res>) => { answers.push(p); } });
    assert.ok(answers.length <= 1, 'at most one respondWith');
    return { req, answer: answers[0] as Promise<Res> | undefined };
  }

  return { log, fetched, stores, lifecycle, request };
}

const shell: Res = { status: 200, from: 'saved shell' };
const withShell = { [CACHE]: { '/': shell } };
const answers = (status: number): Fetch => async () => ({ status, from: 'network' });
const offline = new Error('no connection');
const unreachable: Fetch = () => Promise.reject(offline);

test("install saves the shell in this build's cache, then takes over", async () => {
  const sw = load();
  await sw.lifecycle('install');
  assert.deepEqual(sw.log, [`open ${CACHE}`, 'addAll /', 'skipWaiting']);
});

test('activate deletes every other cache, then claims the open pages', async () => {
  const sw = load({ saved: { 'vibmngr-shell-old': {}, [CACHE]: {}, 'something-else': {} } });
  await sw.lifecycle('activate');
  assert.deepEqual(sw.log, ['delete vibmngr-shell-old', 'delete something-else', 'claim']);
  assert.deepEqual([...sw.stores.keys()], [CACHE]);
});

test('writes, /api/, other sites and files that are not precached are left to the browser', () => {
  // Every path is also in the cache, so only the worker's own rules keep it from answering.
  const sw = load({ saved: { [CACHE]: { '/': shell, '/api': shell, '/api/now': shell, '/assets/x.js': shell } }, net: answers(200) });
  const left: [string, { method?: string; mode?: string }][] = [
    ['/', { method: 'POST' }],
    ['/', { method: 'POST', mode: 'navigate' }],
    ['/api', {}],
    ['/api/now', {}],
    ['/api', { mode: 'navigate' }],
    ['/api/now', { mode: 'navigate' }],
    ['https://elsewhere.test/', {}],
    ['https://elsewhere.test/', { mode: 'navigate' }],
    ['/assets/x.js', {}],
  ];
  for (const [path, options] of left) {
    assert.equal(sw.request(path, options).answer, undefined, `${options.method ?? 'GET'} ${path} ${options.mode ?? ''}`);
  }
  assert.equal(sw.fetched.length, 0, 'the worker fetched nothing for them either');
});

test("a page is the network's answer while the status is under 500, even with a saved shell", async () => {
  for (const status of [200, 302, 404, 499]) {
    const sw = load({ saved: withShell, net: answers(status) });
    const { req, answer } = sw.request('/now', { mode: 'navigate' });
    assert.deepEqual(await answer, { status, from: 'network' });
    assert.equal(sw.fetched.length, 1);
    assert.equal(sw.fetched[0], req, 'the request itself was sent on');
  }
});

test('a page is the saved shell when the server answers 500 or more, or cannot be reached', async () => {
  for (const net of [answers(500), answers(503), unreachable]) {
    const sw = load({ saved: withShell, net });
    assert.equal(await sw.request('/now', { mode: 'navigate' }).answer, shell);
    assert.equal(sw.fetched.length, 1, 'the server was asked first');
  }
});

test("with no saved shell a page gets the server's error answer, or the network's own error", async () => {
  // Another build's shell is not this build's: it must not be used.
  const saved = { 'vibmngr-shell-old': { '/': shell } };
  const broken = load({ saved, net: answers(503) });
  assert.deepEqual(await broken.request('/', { mode: 'navigate' }).answer, { status: 503, from: 'network' });
  const down = load({ saved, net: unreachable });
  await assert.rejects(down.request('/', { mode: 'navigate' }).answer!, (err) => err === offline);
});

test("a precached file that is not a page comes from this build's cache, else from the network", async () => {
  const kept = load({ saved: withShell, net: answers(200) });
  assert.equal(await kept.request('/').answer, shell);
  assert.equal(kept.fetched.length, 0);

  const empty = load({ saved: { 'vibmngr-shell-old': { '/': shell } }, net: answers(200) });
  const { req, answer } = empty.request('/');
  assert.deepEqual(await answer, { status: 200, from: 'network' });
  assert.equal(empty.fetched.length, 1);
  assert.equal(empty.fetched[0], req);
});
