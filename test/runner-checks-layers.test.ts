// The checks job runs the project's layers in order and stops at the first one that does not pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { ProjectChecks } from '../shared/check-layers.ts';
import type { ChecksPayload, CheckSpec, RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

async function attempt(t: { after(fn: () => void): void }, touch: string) {
  const remote = makeRemote(); const root = tempDir('vibmngr-layers-home-'); const outside = tempDir('vibmngr-layers-out-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  sh(wt.dir, 'config', 'user.email', 'a@b.c'); sh(wt.dir, 'config', 'user.name', 'a');
  writeFileSync(join(wt.dir, touch), 'x\n');
  sh(wt.dir, 'add', touch);
  sh(wt.dir, 'commit', '-q', '-m', 'The attempt');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const events: RunnerEvent[] = [];
  const job = (checks: CheckSpec[], layers?: ProjectChecks) => runChecksJob({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: (e) => events.push(e), log: () => {}, signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  }, {
    kind: 'checks', project, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' }, base_sha: remote.seed, head_sha: head, timeout_s: 20,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false },
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
    ...(layers ? { layers } : {}),
  } satisfies ChecksPayload);
  const log = join(outside, 'runs');
  const ran = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  const mark = (name: string, code = 0) => exit0(`echo ${name} >> '${log}'; exit ${code}`);
  const layersOf = () => events.map((e) => (e.data as { layer: string }).layer);
  return { job, events, ran, mark, layersOf };
}

test('a failing static command stops the job before the own checks run, and the failure names it', async (t) => {
  const a = await attempt(t, 'src.txt');
  const r = await a.job([a.mark('own')], { static: [a.mark('static', 1)], affects: [], full: [] });
  assert.equal(r.outcome, 'failed');
  assert.deepEqual(a.ran().filter((x) => x === 'own'), []);
  assert.ok(a.ran().every((x) => x === 'static'));
  assert.ok(JSON.stringify(r).includes('static'), 'the result names the failing command');
  assert.ok(a.layersOf().every((l) => l === 'static'));
});

test('an affects command runs only when the diff touches a matching path', async (t) => {
  const hit = await attempt(t, 'web.txt');
  const rules = (a: typeof hit) => ({ static: [], affects: [{ paths: ['web.*'], check: a.mark('web') }, { paths: ['api/*'], check: a.mark('api') }], full: [] });
  assert.equal((await hit.job([hit.mark('own')], rules(hit))).outcome, 'passed');
  assert.deepEqual(hit.ran(), ['own', 'web']);
  assert.deepEqual(hit.layersOf(), ['own', 'affected']);
  const miss = await attempt(t, 'other.txt');
  assert.equal((await miss.job([miss.mark('own')], rules(miss))).outcome, 'passed');
  assert.deepEqual(miss.ran(), ['own']);
});

test('every layer runs in order, each report carries its layer, and the full layer comes last', async (t) => {
  const a = await attempt(t, 'src.txt');
  const r = await a.job([a.mark('own')], { static: [a.mark('static')], affects: [], full: [a.mark('full')] });
  assert.equal(r.outcome, 'passed');
  assert.deepEqual(a.ran(), ['static', 'own', 'full']);
  assert.deepEqual(a.layersOf(), ['static', 'own', 'full']);
});

test('a payload without layers runs only the own checks, as before', async (t) => {
  const a = await attempt(t, 'src.txt');
  assert.equal((await a.job([a.mark('own')])).outcome, 'passed');
  assert.deepEqual(a.ran(), ['own']);
  assert.deepEqual(a.layersOf(), ['own']);
});

test('layers with no command at all give what no checks give today', async (t) => {
  const a = await attempt(t, 'src.txt');
  const plain = await a.job([]);
  const layered = await a.job([], { static: [], affects: [], full: [] });
  assert.deepEqual(layered, plain);
  assert.equal(layered.outcome, 'could_not_run');
});

test('a second run of the same commit reuses the cached static, own and affected passes and runs the full layer again', async (t) => {
  const a = await attempt(t, 'web.txt');
  const layers = () => ({ static: [a.mark('static')], affects: [{ paths: ['web.*'], check: a.mark('affected') }], full: [a.mark('full')] });
  const first = await a.job([a.mark('own')], layers());
  assert.equal(first.outcome, 'passed');
  assert.deepEqual(a.ran().sort(), ['affected', 'full', 'own', 'static']);
  const seen = a.events.length;
  const second = await a.job([a.mark('own')], layers());
  assert.equal(second.outcome, 'passed');
  assert.deepEqual(a.ran().slice(4), ['full'], 'only the full command ran again');
  const reports = a.events.slice(seen).map((e) => e.data as { layer: string; cached: boolean });
  assert.deepEqual(reports.map((r) => [r.layer, r.cached]), [['static', true], ['own', true], ['affected', true], ['full', false]]);
  // A failing full command still fails the job although the earlier layers come from the cache.
  const third = await a.job([a.mark('own')], { ...layers(), full: [a.mark('full', 1)] });
  assert.equal(third.outcome, 'failed');
});
