// Release modes (runner/deploy.ts). The first tests are the cases of deploy-test.sh in the loop scripts; its case
// about keeping one log per run has nothing to port, since this module writes no files. git is real, on a temporary
// clone with a local bare origin; ssh is a fake behind the injected runner; the clock is fixed; nothing uses a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deployStep } from '../runner/deploy.ts';
import type { DeployConfig, DeployInput, DeployOutcome, DeployState, DeployStep, Run, SuiteVerdict } from '../runner/deploy.ts';
import { exec } from '../runner/process.ts';
import type { ExecOptions, ExecResult } from '../runner/process.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

const NOW = Date.UTC(2026, 11, 20, 12, 30);
const MIN = 60_000;
const SCRIPT = 'echo updating\n';

const result = (o: Partial<ExecResult> = {}): ExecResult => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, ...o });

interface SshCall { args: string[]; options: ExecOptions }

/** A server behind ssh: it records every call and answers as the test says. git goes to the real git. */
function fakeServer(o: { output?: string; update?: Partial<ExecResult>; snapshot?: Partial<ExecResult>; list?: string; remove?: Partial<ExecResult> } = {}) {
  const calls: SshCall[] = [];
  const run: Run = async (command, args, options) => {
    if (command !== 'ssh') return exec(command, args, options);
    const remote = args.slice(args.indexOf('pct'));
    calls.push({ args, options });
    if (remote[1] === 'snapshot') return result(o.snapshot);
    if (remote[1] === 'exec') return result({ stdout: o.output ?? '{"result": "deployed", "message": "ok"}\n', ...o.update });
    if (remote[1] === 'listsnapshot') return result({ stdout: o.list ?? '' });
    return result(o.remove);
  };
  const verbs = () => calls.map((c) => c.args[c.args.indexOf('pct') + 1]);
  return { run, calls, verbs, deleted: () => calls.filter((c) => c.args.includes('delsnapshot')).map((c) => c.args.at(-1)) };
}

function world(t: { after(fn: () => void): void }) {
  const remote = makeRemote();
  const repo = tempDir('vibmngr-deploy-');
  t.after(() => { remote.close(); rmSync(repo, { recursive: true, force: true }); });
  sh(repo, 'clone', '-q', remote.remote, '.');
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'change');
    return sh(repo, 'rev-parse', 'HEAD');
  };
  const branch = (name: string) => { try { return sh(remote.remote, 'rev-parse', '--verify', `refs/heads/${name}`); } catch { return null; } };
  const tested: string[] = [];
  const step = (sha: string, config: DeployConfig = {}, state: DeployState | null = null, o: Partial<DeployInput> = {}) => deployStep({
    config: { every: 0, ...config }, repo, sha, state, now: NOW,
    runSuite: async (s) => { tested.push(s); return 'passed'; }, ...o,
  });
  return { remote, repo, commit, branch, step, tested };
}

const suite = (v: SuiteVerdict) => ({ runSuite: async () => v });
const codes = (r: DeployStep) => r.outcomes.map((o) => o.code);
const answers = (commit: unknown): typeof fetch => async () => new Response(JSON.stringify({ commit }));
const SSH: DeployConfig = { ssh: 'root@host.invalid', ctid: 127, branches: ['live'] };

/** Plain words only: no ids, commands, addresses or paths. */
function checkWords(outcomes: DeployOutcome[]) {
  for (const { code, tech, plain } of outcomes) {
    assert.ok(code && tech && plain, `${code} has a code and both wordings`);
    assert.doesNotMatch(plain, /[0-9a-f]{7}|[/\\@_]|\b(pct|ssh|git|ctid|oracle|gate|lane|runner|snapshot|branch)\b/i, `plain wording of ${code}: ${plain}`);
  }
}

// ---------- the cases of deploy-test.sh ----------

test('a green full run releases, and the verdict is only what the run returned', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'two' });
  // What broke the old script: another full run leaves a record naming another commit, as failed, meanwhile.
  const r = await w.step(sha, {}, null, { runSuite: async () => { writeFileSync(join(w.repo, 'full.json'), '{"sha":"0","failed":1}'); return 'passed'; } });
  assert.equal(w.branch('deploy'), sha, 'the deploy branch is the default');
  assert.equal(r.state.sha, sha);
  assert.deepEqual(codes(r), ['deploy_sent']);
  checkWords(r.outcomes);
});

test('the full run is on the commit that is released', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'two' });
  await w.step(sha);
  assert.deepEqual(w.tested, [sha]);
});

test('a failed full run holds the commit, reports it once and moves nothing', async (t) => {
  const w = world(t);
  const first = w.commit({ a: 'two' });
  const good = await w.step(first);
  const second = w.commit({ a: 'three' });
  const r = await w.step(second, {}, good.state, suite('failed'));
  assert.deepEqual(codes(r), ['deploy_tests_failed']);
  assert.equal(r.state.held, second);
  assert.equal(r.state.sha, first);
  assert.equal(w.branch('deploy'), first);
  checkWords(r.outcomes);
  const again = await w.step(second, {}, r.state);
  assert.deepEqual(again.outcomes, []);
  assert.deepEqual(w.tested, [first], 'the held commit is not tested again');
});

test('a full run that could not run holds and blames nothing, and the next step releases', async (t) => {
  const w = world(t);
  const before = (await w.step(w.commit({ a: 'two' }))).state;
  const next = w.commit({ a: 'four' });
  const r = await w.step(next, {}, before, suite('could_not_run'));
  assert.deepEqual(r.state, before);
  assert.deepEqual(codes(r), ['deploy_tests_not_run']);
  checkWords(r.outcomes);
  assert.notEqual(w.branch('deploy'), next);
  const thrown = await w.step(next, {}, before, { runSuite: async () => { throw new Error('no room'); } });
  assert.deepEqual(thrown.state, before);
  assert.match(thrown.outcomes[0]!.tech, /no room/);
  await w.step(next, {}, r.state);
  assert.equal(w.branch('deploy'), next);
});

test("the server's result counts even with a log line after it", async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  const server = fakeServer({ output: 'updating\n{"result": "deployed", "message": "ok"}\nsystemd: service restarted\n{"level":"info"}\n' });
  const r = await w.step(sha, SSH, null, { run: server.run });
  assert.equal(w.branch('live'), sha);
  assert.equal(r.state.sha, sha);
  assert.equal(r.state.held, null);
  assert.equal(r.state.live, true);
  assert.deepEqual(codes(r), ['deploy_done']);
  assert.match(r.log!, /service restarted/);
  checkWords(r.outcomes);
});

// ---------- when there is nothing to do ----------

test('a commit already released is left alone, and releases are at least `every` seconds apart', async (t) => {
  const w = world(t);
  const first = w.commit({ a: 'two' });
  const done = await w.step(first, { every: undefined });
  assert.deepEqual((await w.step(first, {}, done.state)).outcomes, []);
  const second = w.commit({ a: 'three' });
  const early = await w.step(second, { every: undefined }, done.state, { now: NOW + 29 * MIN });
  assert.deepEqual(early, { state: done.state, outcomes: [] });
  assert.equal(w.branch('deploy'), first);
  await w.step(second, { every: undefined }, done.state, { now: NOW + 30 * MIN });
  assert.equal(w.branch('deploy'), second);
  assert.deepEqual(w.tested, [first, second]);
});

// ---------- pull mode ----------

test('pull mode moves every branch', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'two' });
  await w.step(sha, { branches: ['deploy', 'stable'] });
  assert.equal(w.branch('deploy'), sha);
  assert.equal(w.branch('stable'), sha);
});

test('a branch that moved elsewhere is reported and never forced; it is tried again later', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'mine' });
  sh(w.repo, 'checkout', '-q', '-b', 'other', 'origin/main');
  const theirs = w.commit({ a: 'theirs' });
  sh(w.repo, 'push', '-q', 'origin', `${theirs}:refs/heads/deploy`);
  const r = await w.step(sha);
  assert.deepEqual(codes(r), ['deploy_push_refused']);
  assert.equal(w.branch('deploy'), theirs);
  assert.equal(r.state.sha, null);
  assert.equal(r.state.held, null);
  assert.equal(r.state.at, NOW);
  checkWords(r.outcomes);
});

// ---------- ssh mode ----------

test('ssh mode takes a snapshot first, then runs the update script as it is at that commit', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  writeFileSync(join(w.repo, 'deploy/remote-update.sh'), 'echo not this one\n');
  const server = fakeServer();
  const r = await w.step(sha, SSH, null, { run: server.run });
  const name = `loopdeploy_${sha.slice(0, 7)}_202612201230`;
  const [snapshot, update] = server.calls;
  assert.deepEqual(server.verbs(), ['snapshot', 'exec', 'listsnapshot']);
  assert.deepEqual(snapshot!.args, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'root@host.invalid', 'pct', 'snapshot', '127', name, '--description', `'loop deploy of ${sha.slice(0, 12)}'`]);
  assert.deepEqual(update!.args.slice(5), ['pct', 'exec', '127', '--', 'bash', '-s', '--', sha]);
  assert.equal(update!.options.input, SCRIPT);
  assert.equal(update!.options.timeoutMs, 20 * MIN);
  assert.equal(r.state.snapshot, name);
});

test('another update script can be named; a commit without one is held before anything runs', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'ops/up.sh': 'echo up\n' });
  const named = fakeServer();
  await w.step(sha, { ...SSH, script: 'ops/up.sh' }, null, { run: named.run });
  assert.equal(named.calls[1]!.options.input, 'echo up\n');
  const missing = fakeServer();
  const r = await w.step(sha, SSH, null, { run: missing.run });
  assert.deepEqual(codes(r), ['deploy_script_missing']);
  assert.equal(r.state.held, sha);
  assert.deepEqual(missing.calls, []);
  checkWords(r.outcomes);
});

test('an empty script setting means the usual script', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  const server = fakeServer();
  const r = await w.step(sha, { ...SSH, script: '' }, null, { run: server.run });
  assert.equal(server.calls[1]!.options.input, SCRIPT);
  assert.deepEqual(codes(r), ['deploy_done']);
});

test('a folder, a link or an empty file is no script: nothing reaches the server', async (t) => {
  const w = world(t);
  symlinkSync('up.sh', join(w.repo, 'link.sh'));
  const sha = w.commit({ 'ops/up.sh': 'echo up\n', 'empty.sh': '\n' });
  for (const script of ['ops', 'ops/', '.', 'link.sh', 'empty.sh']) {
    const server = fakeServer();
    const r = await w.step(sha, { ...SSH, script }, null, { run: server.run });
    assert.deepEqual(codes(r), ['deploy_script_missing'], script);
    assert.equal(r.state.held, sha);
    assert.deepEqual(server.calls, [], script);
    checkWords(r.outcomes);
  }
  assert.deepEqual(w.tested, [], 'no test run is spent on it');
  const server = fakeServer();
  await w.step(sha, { ...SSH, script: './ops/up.sh' }, null, { run: server.run });
  assert.equal(server.calls[1]!.options.input, 'echo up\n');
});

test('a script that cannot be read just now holds and blames nothing', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  const server = fakeServer();
  for (const verb of ['ls-tree', 'blob']) {
    const run: Run = async (command, args, options) => (args.includes(verb) ? result({ code: null, timedOut: true }) : server.run(command, args, options));
    const r = await w.step(sha, SSH, null, { run });
    assert.deepEqual(codes(r), ['deploy_commit_unreadable'], verb);
    assert.equal(r.state.held, null);
    checkWords(r.outcomes);
  }
  assert.deepEqual(server.calls, []);
  assert.deepEqual(w.tested, []);
});

test('without a snapshot nothing is run, and the commit is tried again later', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  const server = fakeServer({ snapshot: { code: 255, stderr: 'no space left\n' } });
  const r = await w.step(sha, SSH, null, { run: server.run });
  assert.deepEqual(server.verbs(), ['snapshot']);
  assert.deepEqual(codes(r), ['deploy_snapshot_failed']);
  assert.match(r.outcomes[0]!.tech, /no space left/);
  assert.equal(r.state.held, null);
  assert.equal(r.state.sha, null);
  assert.equal(w.branch('live'), null);
  checkWords(r.outcomes);
});

const notInstalled: [string, Parameters<typeof fakeServer>[0], string][] = [
  ['rolled_back', { output: '{"result":"rolled_back","message":"health check failed"}\n' }, 'deploy_rolled_back'],
  ['refused', { output: '{"result":"refused","message":"would go backwards"}\n' }, 'deploy_server_refused'],
  ['failed', { output: '{"result":"failed"}\n', update: { code: 1 } }, 'deploy_failed'],
  ['no result line', { output: 'updating\n{"status":"deployed"}\n', update: { code: 1 } }, 'deploy_no_result'],
  ['a script that ran out of time', { output: 'updating\n', update: { code: null, timedOut: true } }, 'deploy_no_result'],
];
for (const [name, answer, code] of notInstalled) {
  test(`${name}: the commit is held and no branch moves`, async (t) => {
    const w = world(t);
    const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
    const server = fakeServer(answer);
    const r = await w.step(sha, SSH, null, { run: server.run });
    assert.deepEqual(codes(r), [code]);
    assert.equal(r.state.held, sha);
    assert.equal(r.state.sha, null);
    assert.equal(w.branch('live'), null);
    checkWords(r.outcomes);
    assert.deepEqual((await w.step(sha, SSH, r.state, { run: server.run })).outcomes, []);
  });
}

test('installed but a branch cannot move: the release stands and the refusal is reported', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  writeFileSync(join(w.remote.remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho no >&2\nexit 1\n', { mode: 0o755 });
  const r = await w.step(sha, SSH, null, { run: fakeServer().run });
  assert.deepEqual(codes(r), ['deploy_done', 'deploy_branches_not_moved']);
  assert.equal(r.state.sha, sha);
  checkWords(r.outcomes);
});

const OLD = [1, 2, 3, 4].map((day) => `loopdeploy_abcdef0_2026120${day}0000`);
const LIST = [...OLD].reverse().map((n) => `\`-> ${n}  2026-12-01 00:00:00  loop deploy of abc`).join('\n')
  + '\n`-> before-upgrade  by hand\n`-> my-loopdeploy_abcdef0_202001010000  by hand\n`-> current  You are here!\n';

test('the newest snapshots of its own are kept, older ones of those go, and no other is touched', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  const server = fakeServer({ list: LIST, output: '{"result":"failed"}\n' });
  await w.step(sha, { ...SSH, snapshots: 2 }, null, { run: server.run });
  assert.deepEqual(server.deleted(), [OLD[0], OLD[1]]);
  const usual = fakeServer({ list: LIST });
  await w.step(sha, SSH, null, { run: usual.run });
  assert.deepEqual(usual.deleted(), [], 'five are kept when nothing else is said');
  const stuck = await w.step(sha, { ...SSH, snapshots: 3 }, null, { run: fakeServer({ list: LIST, remove: { code: 1 } }).run });
  assert.ok(codes(stuck).includes('deploy_snapshots_kept'));
  checkWords(stuck.outcomes);
});

// ---------- the health address ----------

const HEALTH = 'http://user:secret@server.invalid/health?token=abc';

test('with a health address the release is live once the server answers with the commit', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'two' });
  const sent = await w.step(sha, { health: HEALTH });
  assert.equal(sent.state.live, false);
  const old = await w.step(sha, { health: HEALTH }, sent.state, { now: NOW + MIN, fetch: answers(w.remote.seed) });
  assert.deepEqual(old.outcomes, []);
  const live = await w.step(sha, { health: HEALTH }, old.state, { now: NOW + 2 * MIN, fetch: answers(sha.slice(0, 7)) });
  assert.deepEqual(codes(live), ['deploy_live']);
  assert.equal(live.state.live, true);
  checkWords([...sent.outcomes, ...live.outcomes]);
  assert.doesNotMatch(live.outcomes[0]!.tech, /secret|token/, 'no password or token reaches a record');
  assert.deepEqual((await w.step(sha, { health: HEALTH }, live.state, { fetch: answers('x') })).outcomes, []);
});

test('30 minutes without the new commit is reported once', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'two' });
  let state = (await w.step(sha, { health: HEALTH })).state;
  const down: typeof fetch = async () => { throw new Error('refused'); };
  const at = async (min: number) => {
    const r = await w.step(sha, { health: HEALTH }, state, { now: NOW + min * MIN, fetch: down });
    state = r.state;
    return r.outcomes;
  };
  assert.deepEqual(await at(1), []);
  assert.deepEqual(await at(31), []);
  const late = await at(32);
  assert.deepEqual(late.map((o) => o.code), ['deploy_overdue']);
  checkWords(late);
  assert.deepEqual(await at(90), []);
});

// ---------- refused before anything runs ----------

test('a commit that is not a full id, or a container number that is not positive and whole, runs nothing', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'two' });
  const ran: string[] = [];
  const none: Partial<DeployInput> = {
    run: async (command) => { ran.push(command); return result(); },
    runSuite: async () => { ran.push('suite'); return 'passed'; },
    fetch: async () => { ran.push('fetch'); return new Response('{}'); },
  };
  const bad: [string, DeployConfig][] = [
    [sha.slice(0, 7), SSH], ['main', {}], [`${sha}; reboot`, SSH],
    [sha, { ...SSH, ctid: 0 }], [sha, { ...SSH, ctid: -1 }], [sha, { ...SSH, ctid: 1.5 }], [sha, { ...SSH, ctid: undefined }],
    [sha, { ...SSH, ctid: '127; reboot' as unknown as number }], [sha, { ...SSH, script: '../up.sh' }], [sha, { ...SSH, script: '/etc/up.sh' }], [sha, { ...SSH, ssh: '-oProxyCommand=x' }], [sha, { branches: [] }],
  ];
  for (const [commit, config] of bad) {
    const r = await w.step(commit, config, null, none);
    assert.deepEqual(codes(r), ['deploy_bad_settings'], `${commit} ${JSON.stringify(config)}`);
    checkWords(r.outcomes);
    assert.deepEqual((await w.step(commit, config, r.state, none)).outcomes, [], 'the same problem is said once');
  }
  assert.deepEqual(ran, []);
});

test('a commit the clone does not have blames nothing', async (t) => {
  const w = world(t);
  const r = await w.step('1'.repeat(40));
  assert.deepEqual(codes(r), ['deploy_commit_unreadable']);
  assert.equal(r.state.held, null);
  assert.deepEqual(w.tested, []);
  checkWords(r.outcomes);
});
