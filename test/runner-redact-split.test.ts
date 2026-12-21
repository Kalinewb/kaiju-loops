// A provider key that arrives split across two pieces of a job's log is still hidden: in the hider itself, and through a real runner and server.
// The key is made up in the test from parts, so no key-like text sits in this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeLogHider, redact } from '../runner/process.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

type Hook = (path: string, init: RequestInit | undefined) => Response | undefined | Promise<Response | undefined>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const KEY = ['sk', 'test', 'made', 'up', 'AbCdEf0123456789xyz'].join('-');
const tail = (url: string) => new URL(url).pathname.replace('/api/runner/', '');

async function world(adapter: ProviderAdapter, o: { seed?: boolean } = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: { path: string; body: any }[] = [];
  const hooks: { before?: Hook } = {};
  const net: typeof fetch = async (input, init) => {
    const path = tail(String(input));
    let body: any; try { body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined; } catch { /* a text body */ }
    calls.push({ path, body });
    const early = await hooks.before?.(path, init);
    if (early) return early;
    const res = await fetch(input, init);
    if (path !== 'claim') return res;
    const answer = await res.json() as { job?: Record<string, unknown> };
    if (answer.job) answer.job.connection = { api_key: KEY };
    return json(res.status, answer);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  if (o.seed !== false) seedProject(s.db, machineId, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  const count = (p: string) => calls.filter((c) => c.path === p).length;
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  return { s, runner, calls, hooks, count, close };
}



const everythingStored = (w: { s: ReturnType<typeof setup> }): string => {
  const tables = all<{ name: string }>(w.s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").map((t) => t.name);
  const rows = tables.map((t) => JSON.stringify(all(w.s.db, `SELECT * FROM "${t}"`)));
  const logs = join(w.s.dir, 'logs');
  const files = existsSync(logs) ? readdirSync(logs).flatMap((id) => readdirSync(join(logs, id)).map((f) => readFileSync(join(logs, id, f), 'utf8'))) : [];
  return [...rows, ...files].join('\n');
};

/** Everything the hider sends for these pieces, in order, and what each call sent. */
function through(secrets: string[], pieces: string[]) {
  const h = makeLogHider(secrets);
  const calls = pieces.map((p) => h.push(p));
  const last = h.flush();
  return { calls, sent: calls.join('') + last, last };
}

test('hiding each piece alone lets a split key through (the reason for the hider)', () => {
  const cut = 9;
  const alone = [KEY.slice(0, cut), KEY.slice(cut)].map((p) => redact(p, [KEY])).join('');
  assert.equal(alone, KEY);
});

test('a key split at every position across two pieces never appears, and the marker appears once', () => {
  for (let cut = 1; cut < KEY.length; cut++) {
    const { calls, sent } = through([KEY], [`before ${KEY.slice(0, cut)}`, `${KEY.slice(cut)} after`]);
    assert.ok(!sent.includes(KEY), `cut at ${cut}: the whole key is not in what is sent`);
    for (const c of calls) assert.ok(!c.includes(KEY));
    assert.equal(sent, 'before *** after', `cut at ${cut}`);
    assert.equal(sent.split('***').length - 1, 1, `cut at ${cut}: one marker`);
    // No part of the key longer than the safe stretch is ever sent by one call, so a reader of the log cannot join the halves either.
    assert.ok(!sent.includes(KEY.slice(0, 8)), `cut at ${cut}: not even the start of the key`);
  }
});

test('a key split across three pieces, and a key that is the whole of a piece, are hidden', () => {
  assert.equal(through([KEY], [KEY.slice(0, 5), KEY.slice(5, 12), `${KEY.slice(12)}!`]).sent, '***!');
  assert.equal(through([KEY], [KEY]).sent, '***');
  assert.equal(through([KEY], [KEY, KEY]).sent, '******');
  assert.equal(through([KEY], ['x', KEY.slice(0, 7), KEY.slice(7), KEY]).sent, 'x******');
});

test('text with no secret comes out unchanged and complete after the flush, in order', () => {
  const pieces = ['first line\n', 'second ', 'li', 'ne\n', '', 'sk-', 'last without end'];
  const { sent } = through([KEY], pieces);
  assert.equal(sent, pieces.join(''));
});

test('a piece that ends with the first characters of a key which then does not continue is sent in full', () => {
  const start = KEY.slice(0, 6);
  const h = makeLogHider([KEY]);
  const first = h.push(`ok ${start}`);
  assert.ok(first.length >= 'ok '.length && first.length <= `ok ${start}`.length, 'the start may be held for a moment');
  const second = h.push('-ZZZ and more');
  assert.equal(first + second + h.flush(), `ok ${start}-ZZZ and more`);
  // Ending the job while the start is held sends it too.
  const h2 = makeLogHider([KEY]);
  const a = h2.push(`ends with ${start}`);
  assert.equal(a + h2.flush(), `ends with ${start}`);
});

test('no more than the longest secret minus one character is held back', () => {
  const h = makeLogHider([KEY]);
  const text = `${'a'.repeat(100)}${KEY.slice(0, KEY.length - 1)}`;
  const sent = h.push(text);
  assert.ok(text.length - sent.length <= KEY.length - 1);
  assert.equal(sent + h.flush(), text);
});

test('two different secrets are both hidden, also when each is split', () => {
  const other = ['tok', 'made', 'up', 'ZyXwVu9876543210'].join('_');
  const secrets = [KEY, other];
  for (let cut = 1; cut < other.length; cut++) {
    const { sent } = through(secrets, [`a ${KEY.slice(0, 11)}`, `${KEY.slice(11)} b ${other.slice(0, cut)}`, `${other.slice(cut)} c`]);
    assert.equal(sent, 'a *** b *** c', `cut at ${cut}`);
  }
  assert.equal(through(secrets, [`${other} ${KEY}`]).sent, '*** ***');
});

test('with no secrets, or only ones too short to hide, nothing is held back', () => {
  for (const secrets of [[], [''], ['abc']]) {
    const h = makeLogHider(secrets);
    assert.equal(h.push('abc def'), 'abc def');
    assert.equal(h.push('ab'), 'ab');
    assert.equal(h.flush(), '');
  }
});

test('a hider forgets what it held once flushed, and works again', () => {
  const h = makeLogHider([KEY]);
  const a = h.push(KEY.slice(0, 6)); const b = h.flush();
  assert.equal(a + b, KEY.slice(0, 6));
  assert.equal(h.flush(), '');
  assert.equal(h.push(`x ${KEY}`) + h.flush(), 'x ***');
});

const splitting: ProviderAdapter = {
  ...fakeAdapter,
  async run(run): Promise<RoleResult> {
    const cut = 10;
    run.log('starting\n');
    run.log(`the tool printed ${KEY.slice(0, cut)}`);
    run.log(`${KEY.slice(cut)} and went on\n`);
    run.log(`the log ends with ${KEY.slice(0, 7)}`);
    return { state: 'error', text: 'Nothing to report.', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
  },
};

test('through a real runner and server, a key split across two log pieces reaches the stored log hidden, and the text is whole', async (t) => {
  const w = await world(splitting); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true);
  const job = one<{ id: string }>(w.s.db, 'SELECT id FROM jobs');
  const log = readFileSync(join(w.s.dir, 'logs', job.id, 'job.log'), 'utf8');
  assert.ok(!log.includes(KEY), 'no whole key in the log');
  assert.ok(!everythingStored(w).includes(KEY), 'no table and no log holds the key');
  assert.match(log, /starting\nthe tool printed \*\*\* and went on\nthe log ends with /);
  assert.ok(log.endsWith(`the log ends with ${KEY.slice(0, 7)}`), 'the held end was sent when the job ended');
  const logCalls = w.calls.filter((c) => c.path.endsWith('/log')).map((c) => JSON.stringify(c.body)).join('');
  assert.ok(!logCalls.includes(KEY), 'no piece sent to the server held the key');
});
