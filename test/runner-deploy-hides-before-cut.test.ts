// The release step hides keys before it cuts a text (runner/deploy.ts, runner/deploy-job.ts): a cut through a key would
// leave a part of it that the hiding at the end of the job no longer recognises. The keys here are made up. git is real,
// on a temporary clone with a local bare origin; ssh is a fake behind the injected runner; nothing uses a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { runDeployJob } from '../runner/deploy-job.ts';
import { deployStep } from '../runner/deploy.ts';
import type { DeployConfig, DeployInput, DeployStep, Run } from '../runner/deploy.ts';
import { RunnerHome } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { exec } from '../runner/process.ts';
import type { ExecOptions, ExecResult } from '../runner/process.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

const NOW = Date.UTC(2026, 11, 20, 12, 30);
const KEY = 'ZQ7kWmX9pRtV2bNcJ4hGfLs8yDaE3uTo';
const SCRIPT = 'echo updating\n';
const SSH: DeployConfig = { ssh: 'root@host.invalid', ctid: 127, branches: ['live'] };
/** A long error text with the key across the 300th character of it. */
const ACROSS = `${'.'.repeat(288)} ${KEY} and more`;

/** No piece of the key of four or more characters. */
function noPart(text: string, what: string) {
  for (let at = 0; at + 4 <= KEY.length; at++) assert.ok(!text.includes(KEY.slice(at, at + 4)), `${what} holds part of the key`);
}

const result = (o: Partial<ExecResult> = {}): ExecResult => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, ...o });
const DEPLOYED = '\n{"result": "deployed", "message": "ok"}\n';

/** A server behind ssh, as in test/runner-deploy.test.ts. git goes to the real git. */
function fakeServer(o: { output?: string; snapshot?: Partial<ExecResult>; list?: string } = {}) {
  const calls: { args: string[]; options: ExecOptions }[] = [];
  const run: Run = async (command, args, options) => {
    if (command !== 'ssh') return exec(command, args, options);
    const remote = args.slice(args.indexOf('pct'));
    calls.push({ args, options });
    if (remote[1] === 'snapshot') return result(o.snapshot);
    if (remote[1] === 'exec') return result({ stdout: o.output ?? DEPLOYED });
    if (remote[1] === 'listsnapshot') return result({ stdout: o.list ?? '' });
    return result();
  };
  return { run, calls };
}

function world(t: { after(fn: () => void): void }) {
  const remote = makeRemote();
  const repo = tempDir('vibmngr-deploy-hide-');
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
  const step = (sha: string, config: DeployConfig = {}, o: Partial<DeployInput> = {}) => deployStep({
    config: { every: 0, ...config }, repo, sha, state: null, now: NOW, runSuite: async () => 'passed', hide: [KEY], ...o,
  });
  return { remote, repo, commit, step };
}

/** git for everything but the command with this word, which fails with the long error text. */
const failing = (word: string, next: Run = exec): Run => async (command, args, options) =>
  (args.includes(word) ? result({ code: 1, stderr: ACROSS }) : next(command, args, options));

function checkOutcomes(r: DeployStep, code: string) {
  assert.ok(r.outcomes.some((o) => o.code === code), `${code} is among ${r.outcomes.map((o) => o.code).join()}`);
  noPart(JSON.stringify([r.outcomes, r.state]), code);
}

test('a refused push whose error text has a key across the cut holds no part of it', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'two' });
  checkOutcomes(await w.step(sha, {}, { run: failing('push') }), 'deploy_push_refused');
  // The same through git itself, which is given the texts to hide.
  writeFileSync(join(w.remote.remote, 'hooks', 'pre-receive'), `#!/bin/sh\necho '${ACROSS}' >&2\nexit 1\n`, { mode: 0o755 });
  const given: ExecOptions[] = [];
  const r = await w.step(sha, {}, { run: async (command, args, options) => { given.push(options); return exec(command, args, options); } });
  checkOutcomes(r, 'deploy_push_refused');
  assert.ok(given.length > 0 && given.every((o) => o.hide?.includes(KEY)), 'every git command is run with the texts to hide');
});

test('a failed restore point, a result line and an unreadable commit hold no part of a key', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  const snapshot = fakeServer({ snapshot: { code: 1, stderr: ACROSS } });
  checkOutcomes(await w.step(sha, SSH, { run: snapshot.run }), 'deploy_snapshot_failed');
  assert.deepEqual(snapshot.calls[0]!.options.hide, [KEY]);
  const said = fakeServer({ output: `${JSON.stringify({ result: 'failed', message: ACROSS })}\n` });
  checkOutcomes(await w.step(sha, SSH, { run: said.run }), 'deploy_failed');
  for (const word of ['cat-file', 'ls-tree', 'blob']) {
    checkOutcomes(await w.step(sha, SSH, { run: failing(word, fakeServer().run) }), 'deploy_commit_unreadable');
  }
});

test('the log holds no part of a key that stands where a very long output is cut', async (t) => {
  const w = world(t);
  const sha = w.commit({ 'deploy/remote-update.sh': SCRIPT });
  const max = 4 * 1024 * 1024;
  // The last `max` characters of what is printed begin ten characters before the end of the key.
  const program = `const last = ${JSON.stringify(DEPLOYED)}; process.stdout.write('.'.repeat(100) + '${KEY}' + '.'.repeat(${max} - 10 - last.length) + last);`;
  const server = fakeServer();
  const printing: Run = async (command, args, options) =>
    (command === 'ssh' && args.includes('exec') ? exec(process.execPath, ['-e', program], options) : server.run(command, args, options));
  const r = await w.step(sha, SSH, { run: printing });
  checkOutcomes(r, 'deploy_done');
  assert.ok(r.log!.length > max / 2, 'the output was long');
  noPart(r.log!, 'the log');
});

test('a key in the output does not change what the step decides', async (t) => {
  const w = world(t);
  const script = `echo ${KEY}\n`;
  const sha = w.commit({ 'deploy/remote-update.sh': script });
  const old = [1, 2].map((day) => `loopdeploy_abcdef0_2026120${day}0000`);
  const server = fakeServer({ output: `{"result": "deployed", "message": "with ${KEY}"}\n`, list: old.map((n) => `\`-> ${n}`).join('\n') });
  // Words of the result line, of the list of restore points and of the script are hidden too.
  const r = await w.step(sha, { ...SSH, snapshots: 1 }, { run: server.run, hide: [KEY, 'deployed', 'result', 'loopdeploy', 'echo'] });
  assert.deepEqual(r.outcomes.map((o) => o.code), ['deploy_done']);
  assert.equal(r.state.sha, sha);
  assert.equal(r.state.held, null);
  noPart(JSON.stringify([r.outcomes, r.log]), 'the answer');
  assert.equal(server.calls[1]!.options.input, script, 'the script runs as it is at the commit');
  assert.equal(server.calls.at(-1)!.args.at(-1), old[0], 'the older restore point is cleared away');
});

test('the release job: an address of the repository that holds a key is in neither the answer nor the log', async (t) => {
  const root = tempDir('vibmngr-deploy-hide-home-');
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  const logs: string[] = [];
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, hide: [KEY],
    emit: () => {}, log: (x) => { logs.push(x); }, signal: new AbortController().signal, now: () => NOW,
  };
  // The second address is long enough that the reason is cut near the key.
  const long = join(root, ...Array<string>(19).fill('d'.repeat(200)));
  const addresses = [join(root, KEY, 'nothing.git'), join(long, 'e'.repeat(3950 - long.length), KEY)];
  for (const [n, repo_url] of addresses.entries()) {
    logs.length = 0;
    const res = await runDeployJob(env, {
      kind: 'deploy', project: { id: `p${n}`, key: 'N', name: 'Project', repo_url, main_branch: 'main' },
      sha: 'a'.repeat(40), config: { every: 0 }, state: null, suite: 'passed',
    });
    assert.equal(res.outcome, 'not_run');
    assert.ok(logs.join('').includes('***'), 'the address is in the log, with the key hidden');
    noPart(JSON.stringify(res) + logs.join(''), 'the answer or the log');
  }
});

test('without texts to hide an outcome reads as before', async (t) => {
  const w = world(t);
  const sha = w.commit({ a: 'two' });
  const r = await w.step(sha, {}, { hide: undefined, run: failing('push') });
  assert.equal(r.outcomes[0]!.tech, `push of ${sha.slice(0, 7)} to deploy failed: ${ACROSS.slice(0, 300)}`);
});
