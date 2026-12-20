// A release over ssh whose branches could not be moved is retried until they are (runner/deploy.ts). git is real,
// on a temporary clone with a local bare origin whose hook refuses pushes; ssh is a fake behind the injected runner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deployStep } from '../runner/deploy.ts';
import type { DeployConfig, DeployInput, DeployState, DeployStep, Run, SuiteVerdict } from '../runner/deploy.ts';
import { exec } from '../runner/process.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

const NOW = Date.UTC(2026, 11, 20, 12, 30);
const MIN = 60_000;
const SSH: DeployConfig = { ssh: 'root@host.invalid', ctid: 127, branches: ['live'], every: 0 };

/** An origin that refuses the first `refusals` pushes, and a clone to release from. */
function world(t: { after(fn: () => void): void }, refusals = 1) {
  const remote = makeRemote();
  const repo = tempDir('vibmngr-deploy-branches-');
  t.after(() => { remote.close(); rmSync(repo, { recursive: true, force: true }); });
  sh(repo, 'clone', '-q', remote.remote, '.');
  const left = join(remote.remote, 'refusals');
  const refuse = (n: number) => writeFileSync(left, `${n}\n`);
  refuse(refusals);
  writeFileSync(join(remote.remote, 'hooks', 'pre-receive'),
    `#!/bin/sh\nn=$(cat '${left}')\n[ "$n" -gt 0 ] || exit 0\necho $((n - 1)) > '${left}'\nexit 1\n`, { mode: 0o755 });

  let count = 0;
  const commit = () => {
    mkdirSync(join(repo, 'deploy'), { recursive: true });
    writeFileSync(join(repo, 'deploy/remote-update.sh'), 'echo updating\n');
    writeFileSync(join(repo, 'a'), `${++count}\n`);
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'change');
    return sh(repo, 'rev-parse', 'HEAD');
  };
  const branch = () => { try { return sh(remote.remote, 'rev-parse', '--verify', 'refs/heads/live'); } catch { return null; } };

  const ssh: string[][] = [];
  const pushes: string[][] = [];
  const tested: string[] = [];
  const run: Run = async (command, args, options) => {
    if (command === 'ssh') {
      ssh.push(args);
      return { code: 0, signal: null, stdout: args.includes('exec') ? '{"result": "deployed"}\n' : '', stderr: '', timedOut: false };
    }
    if (args[0] === 'push') pushes.push(args);
    return exec(command, args, options);
  };
  const step = (sha: string, state: DeployState | null = null, o: Partial<DeployInput> & { verdict?: SuiteVerdict } = {}) => deployStep({
    config: SSH, repo, sha, state, now: NOW, run,
    runSuite: async (s) => { tested.push(s); return o.verdict ?? 'passed'; }, ...o,
  });
  return { commit, branch, step, refuse, ssh, pushes, tested };
}

const codes = (r: DeployStep) => r.outcomes.map((o) => o.code);

test('a later step moves the branches with no ssh call and no suite run, and says so once', async (t) => {
  const w = world(t);
  const sha = w.commit();
  const released = await w.step(sha);
  assert.deepEqual(codes(released), ['deploy_done', 'deploy_branches_not_moved']);
  assert.equal(w.branch(), null);
  const calls = w.ssh.length;

  const later = await w.step(sha, released.state);
  assert.equal(w.branch(), sha);
  assert.equal(w.ssh.length, calls);
  assert.deepEqual(w.tested, [sha]);
  assert.deepEqual(codes(later), ['deploy_branches_moved']);
  const [moved] = later.outcomes;
  assert.ok(moved!.tech && moved!.plain);
  assert.doesNotMatch(moved!.plain, /[0-9a-f]{7}|[/\\@_]|\b(git|push|branch|branches|commit|ssh)\b/i);
  assert.equal(later.state.pending, null);

  assert.deepEqual((await w.step(sha, later.state)).outcomes, []);
  assert.equal(w.pushes.length, 2, 'nothing is left to push');
});

test('repeated refusals add no outcomes, keep the pace of `every` and are never forced', async (t) => {
  const w = world(t, 3);
  const sha = w.commit();
  const config: DeployConfig = { ...SSH, every: 600 };
  let { state } = await w.step(sha, null, { config });
  const early = await w.step(sha, state, { config, now: NOW + 9 * MIN });
  assert.equal(w.pushes.length, 1, 'too soon to try again');
  state = early.state;
  for (const min of [10, 20]) {
    const r = await w.step(sha, state, { config, now: NOW + min * MIN });
    assert.deepEqual(r.outcomes, []);
    state = r.state;
  }
  assert.equal(w.pushes.length, 3);
  const last = await w.step(sha, state, { config, now: NOW + 30 * MIN });
  assert.deepEqual(codes(last), ['deploy_branches_moved']);
  assert.equal(w.branch(), sha);
  assert.ok(w.pushes.flat().every((a) => !a.startsWith('+') && !/^(-f$|--force)/.test(a)));
});

test('a newer commit that fails the suite does not stop the retry, before or after it is held', async (t) => {
  const w = world(t, 2);
  const first = w.commit();
  const released = await w.step(first);
  const second = w.commit();
  const red = await w.step(second, released.state, { verdict: 'failed' });
  assert.deepEqual(codes(red), ['deploy_tests_failed']);
  assert.equal(red.state.held, second);
  const calls = w.ssh.length;
  const later = await w.step(second, red.state);
  assert.deepEqual(codes(later), ['deploy_branches_moved']);
  assert.equal(w.branch(), first);
  assert.equal(w.ssh.length, calls);
  assert.deepEqual(w.tested, [first, second]);
});

test('a newer successful release replaces the branches still to move', async (t) => {
  const w = world(t, 2);
  const released = await w.step(w.commit());
  const second = w.commit();
  const next = await w.step(second, released.state);
  assert.deepEqual(codes(next), ['deploy_done']);
  assert.equal(next.state.pending, null);
  assert.equal(w.branch(), second);
});

test('a newer release that cannot move the branches either is the one retried', async (t) => {
  const w = world(t, 3);
  const released = await w.step(w.commit());
  const second = w.commit();
  const next = await w.step(second, released.state);
  assert.deepEqual(codes(next), ['deploy_done', 'deploy_branches_not_moved']);
  await w.step(second, next.state);
  assert.equal(w.branch(), second);
});

test('a state saved without the new field works', async (t) => {
  const w = world(t, 0);
  const first = w.commit();
  const { pending, ...old } = (await w.step(first)).state;
  assert.equal(pending, null);
  const stored = JSON.parse(JSON.stringify(old)) as DeployState;
  const same = await w.step(first, stored);
  assert.deepEqual(same.outcomes, []);
  assert.equal(w.pushes.length, 1);
  const second = w.commit();
  assert.deepEqual(codes(await w.step(second, stored)), ['deploy_done']);
  assert.equal(w.branch(), second);
});
