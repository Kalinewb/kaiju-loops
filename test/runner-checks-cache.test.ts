import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runChecks, type RunChecksOptions } from '../runner/checks.ts';
import { openPassCache, PASS_TTL_MS } from '../runner/pass-cache.ts';
import { tempDir } from './helpers/git.ts';
import { unsandboxed } from './helpers/checks.ts';

const root = tempDir('vibmngr-cache-');
test.after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
/** A committed repository, an empty cache folder, and a file outside both that counts how often a command ran. */
function setup() {
  const base = join(root, String(++made));
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const commit = (text: string) => { writeFileSync(join(repo, 'a.txt'), text); git('add', 'a.txt'); git('commit', '-q', '-m', text); return git('rev-parse', 'HEAD^{tree}'); };
  const tree = commit('one');
  const cacheDir = join(base, 'cache');
  const count = join(base, 'count');
  writeFileSync(count, '');
  const counting = `echo ran >>'${count}'`;
  const ran = () => readFileSync(count, 'utf8').split('\n').filter(Boolean).length;
  let now = 1_000_000;
  const run = (cmd: string, o: Partial<RunChecksOptions> = {}, expect = 'exit0') =>
    runChecks([{ cmd, expect }], { cwd: repo, sandbox: unsandboxed, timeoutS: 20, treeSha: tree, cacheDir, clock: () => now, ...o });
  return { base, repo, tree, cacheDir, counting, ran, run, commit, later: (ms: number) => { now += ms; } };
}

// ---------- pass cache ----------
test('a pass on the same tree is not run again, and is reported as cached', async () => {
  const s = setup();
  const first = await s.run(s.counting);
  assert.equal(first.runs[0].report.cached, false);
  const lines: string[] = [];
  const again = await s.run(s.counting, { log: (l) => lines.push(l) });
  assert.equal(s.ran(), 1);
  assert.deepEqual(again.result, { outcome: 'passed' });
  assert.equal(again.runs[0].report.cached, true); assert.equal(again.runs[0].report.ok, true); assert.equal(again.runs[0].report.exit, 0);
  assert.equal(again.runs[0].report.tree_sha, s.tree);
  assert.match(lines.join(''), /passed before on this tree/);
});

test('a new tree, another command or another expectation runs it again', async () => {
  const s = setup();
  await s.run(s.counting);
  await s.run(`${s.counting}; true`);
  await s.run(s.counting, {}, 'contains:');  // not understood: runs nothing
  await s.run(`${s.counting}; echo ok`, {}, 'contains:ok');
  await s.run(`${s.counting}; echo ok`);
  assert.equal(s.ran(), 4);
  const tree = s.commit('two');
  assert.equal((await s.run(s.counting, { treeSha: tree })).runs[0].report.cached, false);
  assert.equal(s.ran(), 5);
});

test('a dirty tree, an unknown tree and a tree that is not the one checked out are never cached', async () => {
  const s = setup();
  for (const treeSha of [null, undefined, 'tree123']) { await s.run(s.counting, { treeSha }); await s.run(s.counting, { treeSha }); }
  assert.equal(s.ran(), 6);
  writeFileSync(join(s.repo, 'a.txt'), 'changed');
  await s.run(s.counting); await s.run(s.counting);
  assert.equal(s.ran(), 8, 'a changed file');
  execFileSync('git', ['-C', s.repo, 'checkout', '-q', '--', 'a.txt']);
  writeFileSync(join(s.repo, 'new.txt'), 'x');
  await s.run(s.counting); await s.run(s.counting);
  assert.equal(s.ran(), 10, 'a new file that is not committed');
  rmSync(join(s.repo, 'new.txt'));
  await s.run(s.counting);
  writeFileSync(join(s.repo, 'a.txt'), 'changed again');
  assert.equal((await s.run(s.counting)).runs[0].report.cached, false, 'a kept pass is not used while the tree is dirty');
});

test('a command that leaves the tree dirty is not remembered', async () => {
  const s = setup();
  const cmd = `${s.counting}; echo made >made.txt`;
  await s.run(cmd);
  rmSync(join(s.repo, 'made.txt'));
  await s.run(cmd);
  assert.equal(s.ran(), 2);
});

test('a kept pass lasts 7 days', async () => {
  const s = setup();
  await s.run(s.counting);
  s.later(PASS_TTL_MS - 1);
  assert.equal((await s.run(s.counting)).runs[0].report.cached, true);
  s.later(1);
  assert.equal((await s.run(s.counting)).runs[0].report.cached, false);
  assert.equal(s.ran(), 2);
  assert.equal(PASS_TTL_MS, 7 * 24 * 60 * 60 * 1000);
});

test('a failure and a command that could not run are not remembered', async () => {
  const s = setup();
  await s.run(`${s.counting}; exit 1`); await s.run(`${s.counting}; exit 1`);
  await s.run(`${s.counting}; kill -KILL $$`); await s.run(`${s.counting}; kill -KILL $$`);
  assert.equal(s.ran(), 4);
});

test('the full suite always runs', async () => {
  const s = setup();
  await s.run(s.counting);
  assert.equal((await s.run(s.counting, { layer: 'full' })).runs[0].report.cached, false);
  assert.equal(s.ran(), 2);
});

test('a stopped job does not pass from the cache', async () => {
  const s = setup();
  await s.run(s.counting);
  assert.equal((await s.run(s.counting, { signal: AbortSignal.abort() })).result.outcome, 'could_not_run');
});

test('a command that finished while the job was being stopped did not run to a pass, and is not kept', async () => {
  const s = setup();
  const stop = new AbortController();
  // The stop arrives as the command ends: too late to kill it.
  const r = await s.run(`${s.counting}; echo done`, { signal: stop.signal, log: (l) => { if (l.startsWith('done')) stop.abort(); } });
  assert.equal(r.result.outcome, 'could_not_run'); assert.match(r.result.detail!, /job was stopped/);
  assert.equal(r.runs[0].report.ok, false);
  assert.equal((await s.run(s.counting + '; echo done')).runs[0].report.cached, false);
});

test('a damaged cache entry counts as a miss and is replaced', async () => {
  const s = setup();
  await s.run(s.counting);
  const [name] = readdirSync(s.cacheDir);
  let runs = 1;
  for (const damaged of ['', 'not json', 'null', '{}', '{"at":"yesterday"}']) {
    writeFileSync(join(s.cacheDir, name), damaged);
    assert.equal((await s.run(s.counting)).runs[0].report.cached, false, damaged);
    assert.equal((await s.run(s.counting)).runs[0].report.cached, true, damaged);
    assert.equal(s.ran(), ++runs);
  }
});

test('a cache folder that cannot be used changes no result', async () => {
  const s = setup();
  const cacheDir = join(s.base, 'count', 'under-a-file');
  assert.equal((await s.run(s.counting, { cacheDir })).result.outcome, 'passed');
  assert.equal((await s.run(s.counting, { cacheDir })).result.outcome, 'passed');
  assert.equal(s.ran(), 2);
});

test('a pass that depended on a ratchet is not kept', () => {
  const s = setup();
  const cache = openPassCache(s.cacheDir, () => 5);
  const key = { tree: s.tree, cmd: 'x', expect: 'exit0' };
  cache.remember(key, { exit: 1, ratchet: true });
  assert.equal(cache.find(key), null);
  cache.remember(key, { exit: 0 });
  assert.deepEqual(cache.find(key), { exit: 0 });
});

test('old entries are removed; other files in the folder are left alone', async () => {
  const s = setup();
  await s.run(s.counting);
  const [old] = readdirSync(s.cacheDir);
  writeFileSync(join(s.cacheDir, 'notes.txt'), 'mine');
  s.later(PASS_TTL_MS);
  await s.run('true');
  const left = readdirSync(s.cacheDir);
  assert.ok(!left.includes(old)); assert.ok(left.includes('notes.txt')); assert.equal(left.length, 2);
});

// ---------- flaky rerun ----------
/** Fails until the command has run `n` times. */
const failsUntil = (s: ReturnType<typeof setup>, n: number) => `${s.counting}; test "$(wc -l <'${join(s.base, 'count')}')" -ge ${n}`;

test('a command that fails and then passes is a pass, reported as flaky', async () => {
  for (const n of [2, 3]) {
    const s = setup();
    const lines: string[] = [];
    const r = await s.run(failsUntil(s, n), { rerun: true, log: (l) => lines.push(l) });
    assert.deepEqual(r.result, { outcome: 'passed' });
    assert.equal(r.runs.length, 1);
    assert.equal(r.runs[0].report.ok, true); assert.equal(r.runs[0].report.flaky, true); assert.equal(r.runs[0].report.exit, 0);
    assert.equal(s.ran(), n);
    assert.match(lines.join(''), /run again/);
  }
});

test('a command that fails three times fails', async () => {
  const s = setup();
  const r = await s.run(`${s.counting}; echo broken; exit 4`, { rerun: true });
  assert.equal(r.result.outcome, 'failed'); assert.equal(r.result.failed?.exit, 4); assert.equal(r.result.failed?.output_tail, 'broken\n');
  assert.equal(r.runs[0].report.flaky, false); assert.equal(s.ran(), 3);
});

test('a command that passes the first time runs once and is not flaky', async () => {
  const s = setup();
  assert.equal((await s.run(s.counting, { rerun: true })).runs[0].report.flaky, false);
  assert.equal(s.ran(), 1);
});

test('could not run is never retried into a pass', async () => {
  const s = setup();
  const stopped = await s.run(`${s.counting}; kill -KILL $$`, { rerun: true });
  assert.equal(stopped.result.outcome, 'could_not_run'); assert.equal(s.ran(), 1);
});

test('a rerun that cannot run stops there as could not run', async () => {
  const s = setup();
  const cmd = `${s.counting}; test "$(wc -l <'${join(s.base, 'count')}')" -ge 2 || exit 1; kill -KILL $$`;
  const r = await s.run(cmd, { rerun: true });
  assert.equal(r.result.outcome, 'could_not_run'); assert.equal(r.runs[0].report.ok, false); assert.equal(r.runs[0].report.flaky, false);
  assert.equal(s.ran(), 2);
});

test('without the settings nothing is kept and nothing is run twice', async () => {
  const s = setup();
  await s.run(s.counting, { cacheDir: undefined }); await s.run(s.counting, { cacheDir: undefined });
  assert.equal(s.ran(), 2);
  assert.equal((await s.run(`${s.counting}; exit 1`)).result.outcome, 'failed');
  assert.equal(s.ran(), 3);
});
