// The steps a breaking-change search and a release write themselves hide the passwords and keys of addresses before they
// are cut (runner/bisect.ts, runner/deploy.ts). The passwords and keys here are made up. git is real, on temporary clones
// with a local bare origin whose hook refuses a push; ssh is a fake behind the injected runner; nothing uses a network.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { runBisectJob } from '../runner/bisect-job.ts';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { BisectInput, MergedTask } from '../runner/bisect.ts';
import { runDeployJob } from '../runner/deploy-job.ts';
import { deployStep } from '../runner/deploy.ts';
import type { DeployConfig, DeployInput, Run } from '../runner/deploy.ts';
import { RunnerHome, ensureClone } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { exec } from '../runner/process.ts';
import type { ExecResult } from '../runner/process.ts';
import type { ChecksResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const NOW = Date.UTC(2026, 11, 20, 12, 30);
const KEY = 'ZQ7kWmX9pRtV2bNcJ4hGfLs8yDaE3uTo';
const PASSWORD = 'Gt6/Mx2qHd9sPb4w';
const PATH_KEY = 'Kp4mT9sWq2LxB7nVd5RfJ3hG';
const WITH_PASSWORD = `https://deploy:${PASSWORD}@host.invalid/app.git`;
const WITH_PATH_KEY = `https://host.invalid/hooks/${PATH_KEY}`;
const BOTH = `could not notify ${WITH_PASSWORD} with ${KEY}`;

/** No piece of four or more characters of any of the secrets. */
function noPiece(text: string, what: string, secrets = [KEY, PASSWORD, PATH_KEY]) {
  for (const secret of secrets) {
    for (let at = 0; at + 4 <= secret.length; at++) {
      assert.ok(!text.includes(secret.slice(at, at + 4)), `${what} holds '${secret.slice(at, at + 4)}'`);
    }
  }
}

/** The remote refuses every push from now on, printing this line. */
function refuse(remote: string, line: string) {
  writeFileSync(join(remote, 'hooks', 'pre-receive'), `#!/bin/sh\necho '${line}' >&2\nexit 1\n`, { mode: 0o755 });
}

function jobEnv(t: TestContext) {
  const root = tempDir('vibmngr-steps-home-');
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const logs: string[] = [];
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, hide: [KEY],
    emit: () => {}, log: (x) => { logs.push(x); }, signal: new AbortController().signal, now: () => NOW,
    sandbox: { available: () => false, allowUnsandboxed: true },
  };
  return { env, root, logs };
}

// ---------- a breaking-change search ----------

/** A main line whose one task, T-1, breaks the suite (the file `v` must read "ok"). */
async function broken(t: TestContext) {
  const remote = makeRemote(); const { env, root, logs } = jobEnv(t);
  t.after(remote.close);
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'Green');
  const red = pushCommit(remote.remote, { v: 'bad\n' }, 'T-1');
  const repo = await ensureClone(env.home, { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' });
  const merged: MergedTask[] = [{ taskId: 'T-1', from: green, sha: red }];
  const search = async (o: Partial<BisectInput> = {}) => {
    logs.length = 0;
    const result = await bisectAndRevert({
      repo, mainBranch: 'main', green, red, merged, workDir: root, hide: [KEY], log: env.log,
      suite: async (dir): Promise<ChecksResult> => (readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? { outcome: 'passed' } : { outcome: 'failed' }),
      ...o,
    });
    const last = result.outcomes.at(-1)!;
    return { result, last, all: JSON.stringify(result.outcomes) + logs.join('') };
  };
  return { remote: remote.remote, env, logs, green, red, search };
}

test('a refused push of the revert: no step and no log line holds the password or the key, and the host is named', async (t) => {
  const w = await broken(t);
  refuse(w.remote, BOTH);
  const r = await w.search();
  assert.equal(r.last.code, 'push_failed');
  assert.match(r.last.tech, /host\.invalid/);
  noPiece(r.all, 'the steps and the log');
});

test('the password and the key that stand where the text of a step is cut leave no piece', async (t) => {
  const w = await broken(t);
  refuse(w.remote, 'MARK');
  const before = (await w.search()).last.tech.indexOf('MARK');
  assert.ok(before > 0);
  for (const [text, secret] of [[WITH_PASSWORD, PASSWORD], [`key ${KEY}`, KEY]] as const) {
    // The secret begins eight characters before the cut at 1000.
    const padding = 1000 - 8 - before - text.indexOf(secret) - 1;
    refuse(w.remote, `${'.'.repeat(padding)} ${text}`);
    const r = await w.search();
    assert.equal(r.last.code, 'push_failed');
    assert.ok(r.last.tech.length > 950, 'the text was cut');
    noPiece(r.all, 'the steps and the log');
  }
});

test('tests that could not run, with such an address in the reason, hold no piece', async (t) => {
  const w = await broken(t);
  const r = await w.search({ suite: async () => ({ outcome: 'could_not_run', detail: `${BOTH} and ${WITH_PATH_KEY}` }) });
  assert.equal(r.last.code, 'could_not_run');
  assert.match(r.last.tech, /host\.invalid/);
  noPiece(r.all, 'the steps and the log');
});

test('the search job hands its texts to hide on, also when the repository cannot be reached', async (t) => {
  const w = await broken(t);
  const payload = {
    kind: 'bisect' as const, project: { id: 'p1', key: 'N', name: 'Project', repo_url: w.remote, main_branch: 'main' },
    green: w.green, red: w.red, merged: [{ task_id: 'T-1', from: w.green, sha: w.red }],
    checks: [{ cmd: 'grep -qx ok v', expect: 'exit0' as const }], timeout_s: 20,
  };
  refuse(w.remote, `refused with ${KEY} at ${WITH_PASSWORD}`);
  const res = await runBisectJob(w.env, payload);
  assert.equal(res.outcome, 'done');
  assert.match(JSON.stringify(res), /push_failed.*refused with \*\*\*/);
  noPiece(JSON.stringify(res) + w.logs.join(''), 'the answer and the log');
  assert.equal(remoteMain(w.remote), w.red);

  const gone = { ...payload, project: { ...payload.project, id: 'p2', key: 'M', repo_url: `${WITH_PASSWORD}?at=${KEY}` } };
  for (const p of [gone, { ...gone, only_look: 'T-1' }]) {
    w.logs.length = 0;
    const lost = await runBisectJob(w.env, p);
    assert.match(w.logs.join(''), /host\.invalid/);
    noPiece(JSON.stringify(lost) + w.logs.join(''), 'the answer and the log');
  }
});

// ---------- a release ----------

const SSH: DeployConfig = { ssh: 'root@host.invalid', ctid: 127, branches: ['live'] };

function release(t: TestContext) {
  const remote = makeRemote();
  const repo = tempDir('vibmngr-steps-deploy-');
  t.after(() => { remote.close(); rmSync(repo, { recursive: true, force: true }); });
  sh(repo, 'clone', '-q', remote.remote, '.');
  const commit = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'change');
    return sh(repo, 'rev-parse', 'HEAD');
  };
  const step = (sha: string, config: DeployConfig = {}, o: Partial<DeployInput> = {}) => deployStep({
    config: { every: 0, ...config }, repo, sha, state: null, now: NOW, runSuite: async () => 'passed', hide: [KEY], ...o,
  });
  return { remote: remote.remote, commit, step };
}

const result = (o: Partial<ExecResult> = {}): ExecResult => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, ...o });
/** git is the real one; behind ssh, the update script prints `output`. */
const server = (output: string): Run => async (command, args, options) => {
  if (command !== 'ssh') return exec(command, args, options);
  return result({ stdout: args.includes('exec') ? output : '' });
};

test('a refused release with a password or a key in an address leaves no piece, also across the 300th character', async (t) => {
  const w = release(t);
  const sha = w.commit('a', 'two');
  for (const [address, secret] of [[WITH_PASSWORD, PASSWORD], [WITH_PATH_KEY, PATH_KEY], [`https://deploy:Gt6?${PASSWORD}@host.invalid/x`, PASSWORD]] as const) {
    // The second line: the secret begins eight characters before the cut; "remote: " stands in front of it.
    for (const padding of [0, 300 - 8 - 'remote: '.length - address.indexOf(secret) - 1]) {
      refuse(w.remote, padding ? `${'.'.repeat(padding)} ${address}` : `${address} ${KEY}`);
      const r = await w.step(sha);
      assert.equal(r.outcomes[0]!.code, 'deploy_push_refused');
      if (!padding) assert.match(r.outcomes[0]!.tech, /host\.invalid/);
      noPiece(JSON.stringify([r.outcomes, r.state, r.log]), address);
    }
  }
});

test('an ordinary address with a sign-in reads //***@host in a release step', async (t) => {
  const w = release(t);
  const sha = w.commit('a', 'two');
  for (const signIn of ['user:secret', 'user:a-much-longer-password']) {
    refuse(w.remote, `see http://${signIn}@server.invalid/health?token=abc`);
    const { tech } = (await w.step(sha)).outcomes[0]!;
    assert.match(tech, /see http:\/\/\*\*\*@server\.invalid\/health /);
    assert.doesNotMatch(tech, /user|secret|longer|token/);
  }
});

test('the log of an update script that prints such addresses holds no piece, and the result is still understood', async (t) => {
  const w = release(t);
  const sha = w.commit('deploy/remote-update.sh', 'echo updating\n');
  const said = JSON.stringify({ result: 'deployed', message: `from ${WITH_PASSWORD}` });
  const r = await w.step(sha, SSH, { run: server(`fetching ${WITH_PASSWORD}\ncalling ${WITH_PATH_KEY}\nkey ${KEY}\n${said}\n`) });
  assert.deepEqual(r.outcomes.map((o) => o.code), ['deploy_done']);
  assert.equal(r.state.sha, sha);
  assert.match(r.log!, /host\.invalid/);
  noPiece(JSON.stringify([r.outcomes, r.state, r.log]), 'the answer');
});

test('a release whose repository cannot be reached gives a detail and a log without the password', async (t) => {
  const { env, root, logs } = jobEnv(t);
  const res = await runDeployJob(env, {
    kind: 'deploy', project: { id: 'p1', key: 'N', name: 'Project', repo_url: `${WITH_PASSWORD}?at=${KEY}`, main_branch: 'main' },
    sha: 'a'.repeat(40), config: { every: 0 }, state: null, suite: 'passed',
  });
  assert.equal(res.outcome, 'not_run');
  assert.match(logs.join(''), /host\.invalid/);
  noPiece(JSON.stringify(res) + logs.join(''), 'the answer and the log');
});

// ---------- texts without an address or a key ----------

test('texts without an address or a key are word for word as before', async (t) => {
  const reason = 'the tests took too long (see notes: a@b, c//d?e#f)';
  const w = await broken(t);
  const searched = await w.search({ suite: async () => ({ outcome: 'could_not_run', detail: reason }) });
  assert.ok(searched.last.tech.endsWith(`the suite could not run on ${w.red.slice(0, 7)}: ${reason}`), searched.last.tech);

  const d = release(t);
  const sha = d.commit('a', 'two');
  const said = 'the other copy has moved on: a@b, c//d?e#f';
  const r = await d.step(sha, {}, { run: async (command, args, options) => (args.includes('push') ? result({ code: 1, stderr: said }) : exec(command, args, options)) });
  assert.equal(r.outcomes[0]!.tech, `push of ${sha.slice(0, 7)} to deploy failed: ${said}`);
});
