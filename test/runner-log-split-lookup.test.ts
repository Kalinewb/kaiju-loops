// git names a host it cannot look up as name:password@host (port 9418), and the password may hold spaces. A job's log
// arrives in pieces cut anywhere: the password is hidden in what is sent and in what is stored wherever the pieces end,
// also when the line is not finished and longer than what is held back. Sensitive data exposure, with boundary value
// testing: the cuts stand at every place, and the line lengths around the held limit. The passwords are made up in the
// test from parts, so no key-like text stands in this file.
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
import { MAX_LOG_CHUNK } from '../shared/runner-api.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const PARTS = ['Zq7Wm', 'Xk9Vr', 'Jt4Hn', 'Pd2Gs'];
const ONE_SPACE = `${PARTS[0]}${PARTS[1]} ${PARTS[2]}${PARTS[3]}`;
const THREE_SPACES = PARTS.join(' ');
const PASSWORDS = [ONE_SPACE, THREE_SPACES];
const message = (password: string) => `fatal: unable to look up someone:${password}@example.invalid (port 9418)`;
const HIDDEN = message('***');
/** The most the runner holds of an unfinished line, and what it keeps of a longer one. */
const LIMIT = 16 * 1024, KEPT = 8 * 1024;

/** Words without ':' or '@', exactly this long, ending in a space. */
const filler = (length: number) => `${'lorem ipsum dolor '.repeat(Math.ceil(length / 18)).slice(0, length - 1)} `;

/** Not even five characters of either password, wherever they were taken from. */
function noPiece(text: string, where: string) {
  for (const password of PASSWORDS) {
    for (let at = 0; at + 5 <= password.length; at++) {
      const found = text.indexOf(password.slice(at, at + 5));
      assert.ok(found < 0, `${where}: a piece of a password is left in …${text.slice(Math.max(0, found - 100), found + 50)}…`);
    }
  }
}

/**
 * A job through a real runner and server that writes these pieces into its log, each as one call. `sent` is every log
 * text sent to the server, joined; `stored` is every row of every table and every log file. `before` runs when all pieces
 * are written and the job still goes on, with a reader of what has been sent so far.
 */
async function logged(t: TestContext, pieces: string[], before?: (sent: () => string) => Promise<void>) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  let sent = '', written = 0;
  const net: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith('/log')) sent += Buffer.from(init?.body as string).toString('utf8');
    return fetch(input, init);
  };
  const adapter: typeof fakeAdapter = {
    ...fakeAdapter,
    async run(run): Promise<RoleResult> {
      const started = performance.now();
      for (const piece of pieces) run.log(piece);
      written = performance.now() - started;
      await before?.(() => sent);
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
  noPiece(sent, 'sent');
  noPiece(stored, 'stored');
  return { sent, log: files.join(''), written };
}

/** Both what is sent and what is stored hold this text, exactly. */
function holds(w: { sent: string; log: string }, text: string, where: string) {
  for (const [name, got] of [['sent', w.sent], ['stored', w.log]] as const) {
    assert.ok(got.includes(text), `${where}: ${name} does not hold the text. It ends with: ${got.slice(-600)}`);
  }
}

test('the message cut into two pieces at every place shows no piece of a password with spaces', async (t) => {
  const pieces: string[] = [];
  let expected = '';
  for (const password of PASSWORDS) {
    const whole = message(password);
    for (let cut = 0; cut <= whole.length; cut++) {
      const n = `case ${pieces.length}`;
      pieces.push(`${n} ${whole.slice(0, cut)}`, `${whole.slice(cut)}\n`);
      expected += `${n} ${HIDDEN}\n`;
    }
  }
  holds(await logged(t, pieces), expected, 'every cut');
});

test('the message cut into three pieces, and into pieces of one character, is hidden', async (t) => {
  const pieces: string[] = [];
  let expected = '';
  for (const password of PASSWORDS) {
    const whole = message(password);
    const colon = whole.indexOf('someone:') + 'someone:'.length, at = whole.indexOf('@');
    const space = whole.indexOf(' ', colon);
    const places = [3, colon - 1, colon, colon + 1, space, space + 1, at - 1, at, at + 1, whole.indexOf('(port'), whole.length - 1];
    for (const first of places) {
      for (const second of places.filter((p) => p > first)) {
        pieces.push(whole.slice(0, first), whole.slice(first, second), `${whole.slice(second)}\n`);
        expected += `${HIDDEN}\n`;
      }
    }
    pieces.push(...whole, '\n');
    expected += `${HIDDEN}\n`;
  }
  holds(await logged(t, pieces), expected, 'three pieces and single characters');
});

const LENGTHS = [['17 KiB', 17 * 1024], ['40 KiB', 40 * 1024], ['the limit plus one', LIMIT + 1]] as const;

test('the message at the end of an unfinished long line is hidden when the rest arrives in the next piece', async (t) => {
  const pieces: string[] = [];
  let expected = '';
  for (const password of PASSWORDS) {
    const whole = message(password);
    const colon = whole.indexOf('someone:') + 'someone:'.length;
    // In the password, at its '@', up to '(port ', and with nothing left to come but the line end.
    const places = [colon + 1, whole.indexOf(' ', colon) + 2, whole.indexOf('@'), whole.indexOf('(port ') + 6, whole.length];
    for (const [, length] of LENGTHS) {
      for (const cut of places) {
        const before = filler(length - cut);
        assert.equal(before.length + cut, length);
        pieces.push(`${before}${whole.slice(0, cut)}`, `${whole.slice(cut)}\n`);
        expected += `${before}${HIDDEN}\n`;
      }
    }
  }
  holds(await logged(t, pieces), expected, 'long lines');
});

for (const [name, length] of LENGTHS) {
  test(`the message at the end of an unfinished line of ${name} is hidden when the job ends there`, async (t) => {
    const whole = message(THREE_SPACES);
    const before = filler(length - whole.length);
    holds(await logged(t, [`${before}${whole}`]), `${before}${HIDDEN}`, 'one piece');
    // The same, with the end of the message in a last piece of its own.
    const start = whole.indexOf('(port ') + 6;
    const shorter = filler(length - start);
    holds(await logged(t, [`${shorter}${whole.slice(0, start)}`, whole.slice(start)]), `${shorter}${HIDDEN}`, 'two pieces');
  });
}

test('two messages in one long line are both hidden, wherever the line is cut', async (t) => {
  const first = message(ONE_SPACE), second = message(THREE_SPACES);
  const pieces: string[] = [];
  let expected = '';
  // What follows the first message is as long as brings the place of the cut to every part of it.
  for (let into = -2; into <= first.length + 2; into++) {
    const before = filler(LIMIT), between = ` ${filler(KEPT - into - second.length - 1)}`;
    pieces.push(`${before}${first}${between}${second}`, '\n');
    expected += `${before}${HIDDEN}${between}${HIDDEN}\n`;
  }
  // Side by side, and each the other way round.
  const before = filler(40 * 1024);
  pieces.push(`${before}${second} ${first}`, '\n');
  expected += `${before}${HIDDEN} ${HIDDEN}\n`;
  holds(await logged(t, pieces), expected, 'two messages');
});

test('a message in quotes behind a very long word, and one in front of it, are hidden', async (t) => {
  const word = 'b'.repeat(20_000);
  const text = `${message(ONE_SPACE)} "someone:${THREE_SPACES}@example.invalid (port 9418)" ${word} ${message(THREE_SPACES)} ${filler(100)}`;
  const hidden = `${HIDDEN} "someone:***@example.invalid (port 9418)" ${word} ${HIDDEN} ${filler(100)}`;
  holds(await logged(t, [`${filler(LIMIT)}${text}`, 'end\n']), `${hidden}end\n`, 'a long word');
});

test('ordinary text with times, addresses of people and long lines arrives byte for byte the same', async (t) => {
  const line = 'at 10:30 [11:45] write to someone@example.com or "other@example.org": see http://example.com/a?b=c key:value é 😀 ';
  const text = `${line}\nStarted 10:30.\n${line.repeat(500)}\n${'plain words only '.repeat(2000)}\n${line.repeat(300)}no line end @ 12:00`;
  const pieces = Array.from({ length: Math.ceil(text.length / 37) }, (_, i) => text.slice(i * 37, i * 37 + 37));
  holds(await logged(t, pieces), text, 'ordinary text');
});

// What must not make the held text grow: a name and ':' at the start of the line, and messages with nothing but a quote
// between them, so that no place in the line is free of a word or a message. Longer than the MAX_LOG_CHUNK the runner
// gathers before it sends, so that some of it can be seen to arrive while the job still goes on.
const UNIT = 'u:pw@h (a 9418)"';
const COUNT = (MAX_LOG_CHUNK + 256 * 1024) / UNIT.length;
const NAMED = `name:value ${filler(MAX_LOG_CHUNK + 64 * 1024)}`;
/** What it is, the line, and what the log holds of it. */
const ENDLESS: [string, string, string][] = [
  ['a name and \':\' at its beginning', NAMED, NAMED],
  ['messages with no space between them', UNIT.repeat(COUNT), UNIT.replace(':pw@', '***').repeat(COUNT)],
];
for (const [name, text, expected] of ENDLESS) {
  test(`an unfinished line with ${name} is sent on as it grows`, async (t) => {
    const pieces = Array.from({ length: Math.ceil(text.length / 1024) }, (_, i) => text.slice(i * 1024, (i + 1) * 1024));
    let during = 0;
    const w = await logged(t, pieces, async (sent) => {
      for (let tries = 0; tries < 500 && sent().length < expected.length - LIMIT; tries++) await new Promise((done) => setTimeout(done, 10));
      during = sent().length;
    });
    // Asked here: a failed assertion inside the job would only end the job.
    assert.ok(during >= expected.length - LIMIT, `only ${during} of ${expected.length} characters were sent while the job went on`);
    assert.ok(w.written < 5000, `writing the pieces took ${Math.round(w.written)} ms`);
    holds(w, expected, name);
  });
}
