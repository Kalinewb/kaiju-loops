// A job's log arrives in pieces cut anywhere. An address with a password that is cut in two or three is still hidden, in
// what is sent to the server and in what is stored, and ordinary text stays as it is. Sensitive data exposure, with
// boundary value testing: the cuts stand at every place in the address, and words stand on both sides of the held limit.
// The password is made up in the test from parts, so no key-like text stands in this file.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { RoleResult } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const PASSWORD = ['Zq7Wm', 'Xk9Vr', 'Jt4Hn', 'Pd2Gs'].join('');
const BEFORE = 'https://someone:', AFTER = '@example.com/x.git';
const ADDRESS = `${BEFORE}${PASSWORD}${AFTER}`;
const HIDDEN = `${BEFORE}***${AFTER}`;
/** Longer than any word the runner holds back. */
const LONG = 'a'.repeat(100_000);

/** Not even five characters of the password, wherever they were taken from. */
function noPiece(text: string, where: string) {
  for (let at = 0; at + 5 <= PASSWORD.length; at++) {
    const found = text.indexOf(PASSWORD.slice(at, at + 5));
    assert.ok(found < 0, `${where}: a piece of the password is left in …${text.slice(Math.max(0, found - 100), found + 50)}…`);
  }
}

/**
 * A job through a real runner and server that writes these pieces into its log, each as one call. `sent` is every log
 * text sent to the server, joined. `stored` is every row of every table and every log file.
 */
async function logged(t: TestContext, pieces: (token: string) => string[]) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  let sent = '', token = '';
  const net: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/log')) sent += Buffer.from(init?.body as string).toString('utf8');
    return fetch(input, init);
  };
  const adapter: typeof fakeAdapter = {
    ...fakeAdapter,
    async run(run): Promise<RoleResult> {
      token = readFileSync(join(home, 'token'), 'utf8').trim();
      for (const piece of pieces(token)) run.log(piece);
      return { state: 'error', text: 'stopped here', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
    },
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  assert.equal(await runner.runOnce(), true);
  const root = join(s.dir, 'logs');
  const files = !existsSync(root) ? [] : readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), 'utf8'));
  const tables = all<{ name: string }>(s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  const stored = [...tables.map((table) => JSON.stringify(all(s.db, `SELECT * FROM "${table.name}"`))), ...files].join('\n');
  return { sent, stored, log: files.join(''), token };
}

/** Both what is sent and what is stored hold this text, exactly. */
function holds(w: { sent: string; log: string }, text: string, where: string) {
  for (const [name, got] of [['sent', w.sent], ['stored', w.log]] as const) {
    assert.ok(got.includes(text), `${where}: ${name} does not hold the text. It ends with: ${got.slice(-600)}`);
  }
}

test('an address cut at every place over two pieces, and at several places over three, is hidden', async (t) => {
  const pieces: string[] = [];
  let expected = '';
  const add = (...parts: string[]) => {
    const n = String(pieces.length);
    pieces.push(`${n} get ${parts[0]}`, ...parts.slice(1, -1), `${parts.at(-1)} done\n`);
    expected += `${n} get ${HIDDEN} done\n`;
  };
  for (let cut = 0; cut <= ADDRESS.length; cut++) add(ADDRESS.slice(0, cut), ADDRESS.slice(cut));
  const places = [1, 4, 6, 7, 8, BEFORE.length - 1, BEFORE.length, BEFORE.length + 4, BEFORE.length + PASSWORD.length, BEFORE.length + PASSWORD.length + 1];
  for (const first of places) {
    for (const second of places.filter((p) => p > first)) add(ADDRESS.slice(0, first), ADDRESS.slice(first, second), ADDRESS.slice(second));
  }
  const w = await logged(t, () => pieces);
  noPiece(w.sent + w.stored, 'sent and stored');
  holds(w, expected, 'every cut');
});

test('a last word without a line end arrives, and an address there is hidden', async (t) => {
  const w = await logged(t, () => ['first line\n', `get ${ADDRESS.slice(0, 24)}`, `${ADDRESS.slice(24)} then the-last-wo`, 'rd']);
  noPiece(w.sent + w.stored, 'sent and stored');
  holds(w, `first line\nget ${HIDDEN} then the-last-word`, 'the last word');
});

test('ordinary text in many small pieces comes out byte for byte the same', async (t) => {
  const text = 'Added 3 files.\n\ttabbed  twice  spaced\r\nwrite to someone@example.com about é, € and 😀: see http://example.com/a?b=c\n\n'
    .repeat(20) + 'no line end @ all';
  const w = await logged(t, () => Array.from({ length: Math.ceil(text.length / 7) }, (_, i) => text.slice(i * 7, i * 7 + 7)));
  holds(w, text, 'ordinary text');
});

test('a word of a million characters without an address arrives whole', async (t) => {
  const word = 'abcdefghij'.repeat(100_000);
  const parts = Array.from({ length: 100 }, (_, i) => word.slice(i * 10_000, (i + 1) * 10_000));
  const w = await logged(t, () => [`one ${word}`, ' two ', ...parts, ' three\n']);
  holds(w, `one ${word} two ${word} three\n`, 'the long words');
});

test('a word too long to hold that has an address in it shows no password', async (t) => {
  const pieces: string[] = [];
  // In one piece that does not end the word, and with the long start in a piece of its own.
  pieces.push(`A ${LONG}${ADDRESS.slice(0, 26)}`, `${ADDRESS.slice(26)} a-end\n`);
  pieces.push(`B ${LONG}`, ADDRESS.slice(0, 20), ADDRESS.slice(20), ' b-end\n');
  // The address begins at the end of the long word and goes on in the next piece, cut at every place in its scheme.
  for (let cut = 1; cut <= 'https://'.length; cut++) pieces.push(`C${cut} ${LONG}${ADDRESS.slice(0, cut)}`, ADDRESS.slice(cut), ' c-end\n');
  // One character at a time after the long start.
  pieces.push(`D ${LONG}`, ...ADDRESS, ' d-end\n');
  // The password itself is the long part.
  pieces.push(`E ${BEFORE}${PASSWORD}${LONG}`, `${PASSWORD}${AFTER} e-end\n`);
  const w = await logged(t, () => pieces);
  noPiece(w.sent + w.stored, 'sent and stored');
  for (const end of ['a-end', 'b-end', 'c-end', 'd-end', 'e-end']) holds(w, `*** ${end}\n`, end);
  holds(w, `B ${LONG}https://*** b-end\n`, 'what stands before the address is kept');
});

test('a known key cut between two pieces is still hidden', async (t) => {
  const w = await logged(t, (key) => [
    `plain ${key.slice(0, 20)}`, `${key.slice(20)} and\n`,
    `long ${LONG}${key.slice(0, 20)}`, `${key.slice(20)} and\n`,
    `in an address https://someone:${key.slice(0, 30)}`, `${key.slice(30)}@example.com/x.git and\n`,
    `last ${key.slice(0, 12)}`, key.slice(12),
  ]);
  for (let at = 0; at + 8 <= w.token.length; at++) assert.ok(!(w.sent + w.stored).includes(w.token.slice(at, at + 8)), `a piece of the key from place ${at} is left`);
  holds(w, `plain *** and\nlong ${LONG}*** and\nin an address https://someone:***@example.com/x.git and\nlast ***`, 'the key');
});

test('git\'s message about a password, which holds spaces, is hidden when its line is cut or has no line end', async (t) => {
  const message = (password: string) => `fatal: unable to look up someone:${password}@example.invalid (port 9418)`;
  const whole = message(PASSWORD);
  const at = whole.indexOf('(port') + '(port '.length;
  const w = await logged(t, () => [`A ${whole.slice(0, 40)}`, whole.slice(40, at), `${whole.slice(at)}\n`, 'B ', whole]);
  noPiece(w.sent + w.stored, 'sent and stored');
  holds(w, `A ${message('***')}\nB ${message('***')}`, 'git\'s message');
});
