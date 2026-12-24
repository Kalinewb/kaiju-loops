// Package tools and git print addresses with a password in them that no list of keys knows. What a project's commands
// print, the job log and the text of a provider check are stored on the server and shown on screens, so the sign-in of
// such an address is hidden there, before any cut. Sensitive data exposure, with boundary value testing: the address
// stands at places across each edge. Every password here is made up, and none stands in a command's own text: the
// commands read what they print from a file outside the work folder.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { runBatchJob } from '../runner/batch.ts';
import { runChecks } from '../runner/checks.ts';
import type { RunChecksOptions } from '../runner/checks.ts';
import { hideInAddresses } from '../runner/console.ts';
import { RunnerHome, createWorktree, git } from '../runner/git.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { installPackages } from '../runner/install.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { checkSandbox } from '../runner/run-sandbox.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import type { CheckSpec, InstallSpec } from '../shared/runner-api.ts';
import { unsandboxed } from './helpers/checks.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the commands are shell commands' };

/** Capitals and digits that stand nowhere else in the texts built here. */
const PASSWORD = 'made-up-Q7Z9X3W5V1J8';
const BEFORE = 'https://someone:', AFTER = '@example.com/x.git';
const ADDRESS = `${BEFORE}${PASSWORD}${AFTER}`;
const HIDDEN = `${BEFORE}***${AFTER}`;

/** Not even five characters of the password, wherever they were taken from. */
function noPiece(text: string, where: string, password = PASSWORD) {
  for (let at = 0; at + 5 <= password.length; at++) assert.ok(!text.includes(password.slice(at, at + 5)), `${where}: a piece of the password is left in ${text.slice(0, 200)} … ${text.slice(-200)}`);
}

/**
 * How many characters of the address stand in front of the cut: inside the scheme, around the middle of the password,
 * its last character, the '@' and what follows.
 */
const ACROSS = [1, BEFORE.length, BEFORE.length + PASSWORD.length / 2, BEFORE.length + PASSWORD.length - 1, BEFORE.length + PASSWORD.length, BEFORE.length + PASSWORD.length + 1];
/** An output whose last `n` characters start `k` characters into the address, and the same with the password hidden. */
function across(n: number, k: number): { text: string; hidden: string } {
  const before = `${'b'.repeat(50)} `, after = ` ${'.'.repeat(n - (ADDRESS.length - k) - 1)}`;
  return { text: `${before}${ADDRESS}${after}`, hidden: `${before}${HIDDEN}${after}` };
}

function folder(t: TestContext) {
  const base = tempDir('vibmngr-output-');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const work = join(base, 'work'), file = join(base, 'output');
  mkdirSync(work);
  return { base, work, file, cat: `cat "${file}"` };
}

async function checked(cwd: string, spec: CheckSpec, o: Partial<RunChecksOptions> = {}) {
  let log = '';
  const r = await runChecks([spec], { cwd, sandbox: unsandboxed, timeoutS: 30, log: (s) => { log += s; }, ...o });
  return { ...r, log };
}

test('a failing command that prints an address with a password on either stream leaves it in no result and no log', scripted, async (t) => {
  const { work, file, cat } = folder(t);
  writeFileSync(file, `could not fetch ${ADDRESS}\n`);
  for (const [cmd, hide] of [[`${cat}; exit 1`, undefined], [`${cat} >&2; exit 1`, undefined], [`${cat}; ${cat} >&2; exit 1`, ['made-up-KEY-H4K6M2P8']]] as const) {
    const r = await checked(work, { cmd, expect: 'exit0' }, { hide });
    assert.equal(r.result.outcome, 'failed', cmd);
    for (const [where, text] of [['output_tail', r.result.failed!.output_tail], ['job log', r.log], ['output', r.runs[0]!.output]] as const) {
      noPiece(text, `${where} of ${cmd}`);
      assert.ok(text.includes(`could not fetch ${HIDDEN}\n`), `${where}: the host is named in ${text}`);
    }
  }
});

test('an address across the edge of the last 4,000 or 20,000 characters leaves no piece of its password', scripted, async (t) => {
  const { work, file, cat } = folder(t);
  for (const edge of [4000, 20_000]) {
    for (const k of ACROSS) {
      const { text, hidden } = across(edge, k);
      writeFileSync(file, text);
      const cmd = `${cat}; exit 1`;
      const r = await checked(work, { cmd, expect: 'exit0' });
      assert.equal(r.result.failed!.output_tail, hidden.slice(-4000), `${edge}, ${k} characters outside`);
      assert.equal(r.log, `$ ${cmd}\n${hidden.slice(-20_000)}\n`, `${edge}, ${k} characters outside`);
      noPiece(`${r.result.failed!.output_tail}${r.log}`, `${edge}, ${k} characters outside`);
    }
  }
});

test('an address across the last 3,000 characters of a failed install leaves no piece in why it failed', scripted, async (t) => {
  const { base, file, cat } = folder(t);
  const remote = makeRemote();
  t.after(() => remote.close());
  // With a package file on the main line, a failed install stops the work.
  pushCommit(remote.remote, { 'package.json': '{}\n' }, 'Packages');
  const home = new RunnerHome(join(base, 'runner'));
  const wt = await createWorktree(home, { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' }, 'N-1', 1);
  const install: InstallSpec = { cmd: `${cat}; exit 1`, timeout_s: 30 };
  for (const k of ACROSS) {
    const { text, hidden } = across(3000, k);
    writeFileSync(file, text);
    let log = '';
    const why = await installPackages({ home, sandbox: { platform: 'darwin' }, log: (s) => { log += s; } }, wt.dir, 'main', install);
    assert.equal(why, `The project's packages could not be installed: "${install.cmd}" ended with exit 1. The end of its output:\n${hidden.slice(-3000)}`, `${k} characters outside`);
    noPiece(`${why}${log}`, `${k} characters outside`);
  }
});

test('a sandbox that did not start and quotes such an address gives a reason without the password', scripted, async (t) => {
  const { base, work, file } = folder(t);
  const bwrap = join(base, 'bwrap'), userHome = join(base, 'home');
  mkdirSync(userHome);
  await git(work, ['init', '-q']);
  writeFileSync(bwrap, `#!${process.execPath}
const { readFileSync, writeSync } = require('node:fs');
const all = process.argv.slice(2), end = all.indexOf('--'), at = all.indexOf('--json-status-fd');
const command = all.slice(end + 1);
if (at >= 0 && at < end) writeSync(Number(all[at + 1]), '{"child-pid":2}\\n');
if (command[1] !== '--version') { process.stderr.write(readFileSync(${JSON.stringify(file)})); process.exit(1); }
if (at >= 0 && at < end) writeSync(Number(all[at + 1]), '{"exit-code":0}\\n');
`);
  chmodSync(bwrap, 0o755);
  const sandbox = checkSandbox({ home: new RunnerHome(join(base, 'runner')), sandbox: { platform: 'linux', bwrap, home: userHome, hidden: [] } });
  // The reason loses everything that looks like a path, and most of an address with it. git's lookup message holds none.
  const said = (password: string) => `unable to look up someone:${password}@example.com (port 9418)`;
  // The reason is cut to its first 4,000 characters: the filler puts the middle of the password on that edge.
  const lead = 'The tests could not be run on this machine: the place they run in did not start. (the sandbox did not start: bwrap: ';
  const onEdge = 4000 - lead.length - said('').indexOf('@') - PASSWORD.length / 2;
  for (const message of [`. ${said(PASSWORD)}`, `${'.'.repeat(onEdge - 1)} ${said(PASSWORD)}`, `. ${ADDRESS}`]) {
    writeFileSync(file, `bwrap: ${message}\n`);
    const r = await checked(work, { cmd: 'true', expect: 'exit0' }, { sandbox });
    assert.equal(r.result.outcome, 'could_not_run');
    assert.ok(r.result.detail!.startsWith(lead), r.result.detail);
    noPiece(`${r.result.detail}${r.log}${r.runs[0]!.output}`, message.slice(-80));
    if (message === `. ${said(PASSWORD)}`) assert.equal(r.result.detail, `${lead}. ${said('***')})`);
  }
});

test('a contains: check with the whole address as its text is judged on what was printed, and passes', scripted, async (t) => {
  const { work, file, cat } = folder(t);
  writeFileSync(file, `using ${ADDRESS}\n`);
  for (const cmd of [cat, `${cat} >&2`]) {
    const r = await checked(work, { cmd, expect: `contains:${ADDRESS}` });
    assert.equal(r.result.outcome, 'passed', cmd);
    assert.equal(r.runs[0]!.output, `using ${HIDDEN}\n`);
    noPiece(r.log.replaceAll(cmd, ''), 'job log');
  }
});

test('a full test run whose install fails while printing such an address leaves no piece in its detail', scripted, async (t) => {
  const { base, file, cat } = folder(t);
  const remote = makeRemote();
  t.after(() => remote.close());
  const main = pushCommit(remote.remote, { 'package.json': '{}\n' }, 'Packages');
  writeFileSync(file, `npm error fetching ${ADDRESS}\n`);
  let log = '';
  const env: JobEnv = {
    home: new RunnerHome(join(base, 'runner')), adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { log += s; },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, hide: [],
  };
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const r = await runBatchJob(env, { kind: 'batch', batch_id: 'b1', project, sha: main, checks: [{ cmd: 'true', expect: 'exit0' }], timeout_s: 30, install: { cmd: `${cat}; exit 1`, timeout_s: 30 } });
  assert.ok(r.detail!.includes(`npm error fetching ${HIDDEN}`), r.detail);
  noPiece(`${r.detail}${log}`, 'the full test run');
});

// Through a real runner and server.

/** A server and a runner with these adapters. */
async function world(t: TestContext, adapters: ProviderAdapter[]) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const calls: { path: string; body: string }[] = [];
  const net: typeof fetch = async (input, init) => {
    calls.push({ path: new URL(String(input)).pathname.replace('/api/runner/', ''), body: typeof init?.body === 'string' ? init.body : '' });
    return fetch(input, init);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: adapters[0]!.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf(adapters), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  const sent = (end: string) => calls.filter((c) => c.path.endsWith(end)).map((c) => c.body).join('\n');
  /** Every row of every table of the server's database, and every log file, as text. */
  const stored = () => {
    const tables = all<{ name: string }>(s.db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    const root = join(s.dir, 'logs');
    const logs = !existsSync(root) ? [] : readdirSync(root, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), 'utf8'));
    return [...tables.map((table) => JSON.stringify(all(s.db, `SELECT * FROM "${table.name}"`))), ...logs].join('\n');
  };
  const token = () => readFileSync(config.tokenFile, 'utf8').trim();
  return { runner, sent, stored, token };
}

/** An adapter whose run writes these pieces into the job log, each as one call. */
const writes = (pieces: (token: string) => string[], token: () => string): ProviderAdapter => ({
  ...fakeAdapter,
  async run(run): Promise<RoleResult> {
    for (const piece of pieces(token())) run.log(piece);
    return { state: 'error', text: 'stopped here', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1 };
  },
});

test('a log line written by a job arrives at the server without the password', async (t) => {
  let token = () => '';
  const w = await world(t, [writes(() => [`cloning ${ADDRESS}\n`], () => token())]);
  token = w.token;
  assert.equal(await w.runner.runOnce(), true);
  noPiece(w.sent('/log') + w.stored(), 'sent and stored');
  assert.ok(w.sent('/log').includes(`cloning ${HIDDEN}`), w.sent('/log'));
});

test('hiding an address does not let the rest of a known key through, when the key is cut between two log pieces', async (t) => {
  let token = () => '';
  // The key stands where an address holds one: as a named value and as a password.
  const w = await world(t, [writes((key) => [
    `get https://example.com/x?token=${key.slice(0, 24)}`, `${key.slice(24)} then `,
    `get https://someone:${key.slice(0, 30)}`, `${key.slice(30)}@example.com/x.git done\n`,
  ], () => token())]);
  token = w.token;
  assert.equal(await w.runner.runOnce(), true);
  const out = w.sent('/log') + w.stored();
  for (let at = 0; at + 8 <= w.token().length; at++) assert.ok(!out.includes(w.token().slice(at, at + 8)), `a piece of the key from place ${at} is left in ${w.sent('/log')}`);
  assert.ok(out.includes('example.com/x.git done'), w.sent('/log'));
});

test('the hello hides the address in the text of a provider check that passed, and leaves an ordinary text', async (t) => {
  const check = (tech: string) => async () => ({ ok: true, tech, plain: 'It answered.' });
  const w = await world(t, [
    { ...fakeAdapter, check: check(`version 2 from ${ADDRESS}`) },
    { ...fakeAdapter, kind: 'second', check: check('second: version 2.4 (npm:react@18.2.0) at https://example.com/x') },
  ]);
  await w.runner.connect();
  noPiece(w.sent('hello') + w.stored(), 'sent and stored');
  const techs = (JSON.parse(w.sent('hello')).providers as { tech: string }[]).map((p) => p.tech);
  assert.deepEqual(techs, [`version 2 from ${HIDDEN}`, 'second: version 2.4 (npm:react@18.2.0) at https://example.com/x']);
});

/** What git says when it cannot look up the host of this address. No network is needed: the name never exists. */
function gitSays(address: string): string {
  try {
    execFileSync('git', ['ls-remote', address], { stdio: 'pipe', env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } });
  } catch (e) {
    return String((e as { stderr: Buffer }).stderr);
  }
  throw new Error('git found a host that does not exist');
}

test('git\'s message for a host it cannot look up is hidden, and the host stays', () => {
  const token = 'made-up-token-Q7Z9X3W5V1J8';
  for (const [signIn, password, shown] of [
    [`someone:${PASSWORD}`, PASSWORD, 'someone:***@host.invalid'],
    [`:${PASSWORD}`, PASSWORD, ':***@host.invalid'],
    [`someone:${PASSWORD}`, PASSWORD, 'someone:***@host.invalid:1234'],
    // git decodes the address before it quotes it.
    ['someone:made%20up%40Q7Z9X3W5', 'made up@Q7Z9X3W5', 'someone:***@host.invalid'],
    // A short password is hidden with the ':' and '@' around it, as in every address.
    ['someone:Q7z9', 'Q7z9', 'someone***host.invalid'],
    [token, token, '***@host.invalid'],
  ] as const) {
    const host = shown.slice(shown.indexOf('host.invalid'));
    const said = gitSays(`git://${signIn}@${host}/x.git`);
    assert.ok(said.includes(password) && said.includes('9418') !== (signIn === token && host.includes(':')), `git quotes the sign-in: ${said}`);
    const hidden = hideInAddresses(said);
    assert.ok(!hidden.includes(password), hidden);
    assert.ok(hidden.includes(shown), hidden);
  }
});

test('git\'s message is found in every language git speaks here, also with something in front of it', () => {
  const sign = `someone:${PASSWORD}@host.invalid`, hidden = 'someone:***@host.invalid';
  for (const line of [
    (a: string) => `Schwerwiegend: Fehler bei Suche nach ${a} (Port 9418) (Der Name oder der Dienst ist nicht bekannt).`,
    (a: string) => `fatal : impossible de rechercher ${a} (port 9418) (Nom ou service inconnu)`,
    (a: string) => `fatal: no se puede revisar ${a} (puerto 9418) (Nombre o servicio desconocido)`,
    (a: string) => `fatal: „${a}“ (порт 9418) не може да се открие („x“)`,
    (a: string) => `致命错误：无法查找 ${a}（端口 9418）（未知的名称或服务）`,
    (a: string) => `10:30 [npm] fatal: unable to look up ${a} (port 9418) (Name or service not known)`,
    (a: string) => `[10:30:12] git clone failed: fatal: unable to look up ${a} (port 9418) (x)`,
  ]) {
    const out = hideInAddresses(line(sign));
    noPiece(out, line(sign));
    assert.ok(out.includes('host.invalid') && out.includes('9418'), out);
    if (!line('').startsWith('[10')) assert.equal(out, line(hidden));
  }
  // A token on its own comes with the port of the address, also behind a time.
  const token = 'made-up-token-Q7Z9X3W5V1J8';
  assert.equal(hideInAddresses(`10:30 fatal: unable to look up ${token}@host.invalid (port 1234)`), '10:30 fatal: unable to look up ***@host.invalid (port 1234)');
});

test('a package name, an email address, a git address without a scheme, stack traces and local addresses stay', () => {
  for (const text of [
    'npm:react@18.2.0', '+ npm:react@18.2.0 (peer 2)', 'someone@example.com at 10:30', 'git@example.com:org/project.git',
    'error: see someone@example.com (port 9418)', 'pnpm: alias:react@18.2.0 (took 1200)',
    'TypeError: x is not a function\n    at run (file:///home/a/work/node_modules/@scope/pkg/dist/index.js:12:5)\n    at file:///home/a/work/src/@types/x.ts:3:1\n    at async file:///home/a/work/node_modules/@scope/other/a.js:1:2',
    'GET http://localhost:3000/@vite/client\n    at http://localhost:3000/@vite/client:12:5',
  ]) assert.equal(hideInAddresses(text), text, text);
});

test('a very long word of an address and \'@\' signs does not hold up the search, and its password is not shown', () => {
  const size = 200_000;
  const start = `${BEFORE}${PASSWORD}`, end = '@example.com/x.git';
  const words = [
    `${start}${'@'.repeat(size - start.length - end.length)}${end}`,
    `${start}${'@a'.repeat((size - start.length - end.length) / 2)}${end}`,
    // With a '/' the address cannot be read, so it is taken apart.
    `${BEFORE}made/${PASSWORD}${'@'.repeat(size)}${end}`,
    // What a sentence puts behind an address, in a long run that does not end the word.
    `${ADDRESS}${':'.repeat(size)}a`,
    `${'x:y@h (port 9418) '.repeat(size / 20)}${ADDRESS}`,
    `${'x:y'.repeat(size / 3)}@h (port 9418)`,
  ];
  for (const [i, word] of words.entries()) {
    const started = performance.now();
    const hidden = hideInAddresses(word);
    assert.ok(performance.now() - started < 5000, `the search of word ${i} took too long`);
    noPiece(hidden, `word ${i}`);
  }
  assert.equal(hideInAddresses(words[0]!), `https://***${end}`);
  // With no more than 50 each '@' is still tried, and only the password is hidden.
  assert.equal(hideInAddresses(`https://someone:${PASSWORD}@example.com/${'a@'.repeat(40)}`), `https://someone:***@example.com/${'a@'.repeat(40)}`);
});
