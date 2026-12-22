// The sample runner against a real server over HTTP: a task of the sample project is built, tested, reviewed and merged
// on the scratch repository by the fake provider, and leaves cost and tokens behind.
import { sh, tempDir } from './helpers/git.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { keepToSample, makeScratchRepo, sampleIdeas, startSampleRunner } from '../runner/sample-runner.ts';
import type { SampleRunner, SampleRunnerOptions } from '../runner/sample-runner.ts';
import type { JobPayload } from '../shared/runner-api.ts';
import { addTask, all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function world() {
  const s = setup();
  const folder = tempDir('vibmngr-sample-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const started: SampleRunner[] = [];
  const start = async (o: Partial<SampleRunnerOptions> = {}) => {
    const handle = await startSampleRunner({ folder, server: url, pollMs: 20, workMs: 0, ...o });
    started.push(handle);
    return handle;
  };
  const close = async () => {
    for (const h of started) await h.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    rmSync(folder, { recursive: true, force: true }); s.close();
  };
  const join_ = () => createJoinCode(s.db).code;
  /** The sample project on the machine that has just joined. */
  const seed = (handle: SampleRunner, o: Parameters<typeof seedProject>[2] = {}) => {
    seedProject(s.db, one<{ id: string }>(s.db, 'SELECT id FROM machines').id, { repoUrl: handle.origin, ...o });
  };
  return { s, folder, url, start, seed, code: join_, close };
}

const stageOf = (w: { s: ReturnType<typeof setup> }, id = 'N-1') => one<{ stage: string }>(w.s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
async function until(what: () => boolean, why: string) {
  for (let i = 0; i < 1500 && !what(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(what(), why);
}

test('a task of the sample project is built, tested, reviewed and merged on the scratch repository, with its cost', async (t) => {
  const w = await world(); t.after(w.close);
  const handle = await w.start({ joinCode: w.code() });
  const seeded = sh(handle.origin, 'rev-parse', 'refs/heads/main');
  assert.equal(sh(handle.origin, 'rev-list', '--count', 'main'), '1', 'the scratch repository starts with one commit');
  // A command and a script that a person typed into the task: neither is run.
  const typed = join(w.folder, 'typed-command-ran');
  w.seed(handle, { checks: [{ cmd: `touch ${typed}`, expect: 'exit0' }], body: 'Add it.\nFAKE-SCRIPT: {"state":"error"}' });
  await until(() => stageOf(w) === 'merged', 'the task was merged within 30 seconds');
  await handle.stop();

  assert.equal(sh(handle.origin, 'rev-parse', 'refs/heads/main^'), seeded);
  assert.match(sh(handle.origin, 'show', 'refs/heads/main:changes/N-1.md'), /^# Task N-1\n\nA made-up change for the sample project\./);
  assert.equal(existsSync(typed), false, 'the typed check command never ran');
  assert.deepEqual(all<any>(w.s.db, 'SELECT cmd, ok FROM check_runs').map((c) => [c.cmd, c.ok]), [['test -f changes/N-1.md', 1]]);

  await w.s.login();
  const now = await w.s.call('GET', `/api/now?since=${new Date().setHours(0, 0, 0, 0)}`);
  assert.equal(now.status, 200);
  assert.equal(now.json.figures.mergedToday, 1);

  const runs = all<any>(w.s.db, 'SELECT * FROM model_runs ORDER BY started_at, rowid');
  // The practice provider has no provider row, so a run names none.
  assert.deepEqual(runs.map((r) => [r.role, r.provider_id, r.state]), [['build', null, 'ok'], ['review', null, 'ok']]);
  for (const r of runs) assert.ok(r.cost_usd > 0 && r.tokens_in > 0 && r.tokens_out > 0);
});

test('stop() ends the sample runner cleanly, and a restart carries on with no new code', async (t) => {
  const w = await world(); t.after(w.close);
  const first = await w.start({ joinCode: w.code(), workMs: 60_000 });
  w.seed(first);
  await until(() => stageOf(w) === 'building', 'the build started');
  const stopping = Date.now();
  await first.stop();
  assert.ok(Date.now() - stopping < 10_000, 'a running job is ended, not waited out');
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE state='leased'").length, 0, 'it reported what it was doing');
  assert.equal(first.runner.client.pending(), 0);
  const jobs = () => all(w.s.db, 'SELECT 1 FROM jobs WHERE started_at IS NOT NULL').length;
  const before = jobs();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(jobs(), before, 'nothing is claimed after stop()');

  const main = sh(first.origin, 'rev-parse', 'refs/heads/main');
  const second = await w.start();
  assert.equal(second.origin, first.origin);
  assert.equal(sh(second.origin, 'rev-parse', 'refs/heads/main'), main, 'the scratch repository is kept');
  await until(() => stageOf(w) === 'merged', 'the task was merged after the restart');
  assert.equal(all(w.s.db, 'SELECT 1 FROM machines').length, 1);
});

test('a new task is sorted as "now" with one check, then merged, even when its people are set to a real provider', async (t) => {
  const w = await world(); t.after(w.close);
  const handle = await w.start({ joinCode: w.code() });
  w.seed(handle);
  w.s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  w.s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude','[]',?)").run(Date.now());
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',1)").run();
  addTask(w.s.db, 'N-2', 2, { stage: 'triage', checks: [], title: sampleIdeas(1) });
  await until(() => stageOf(w, 'N-2') === 'merged', 'the idea was triaged, built and merged');
  await handle.stop();
  assert.deepEqual(JSON.parse(one<any>(w.s.db, "SELECT checks FROM tasks WHERE id='N-2'").checks), [{ cmd: 'test -f changes/N-2.md', expect: 'exit0' }]);
  assert.match(sh(handle.origin, 'show', 'refs/heads/main:changes/N-2.md'), /^# Shop: show how many/);
  // A run by Claude would be stored under the 'v1' row, with a Claude model.
  assert.equal(all(w.s.db, "SELECT 1 FROM model_runs WHERE provider_id IS NOT NULL OR model_id NOT LIKE 'fake-%'").length, 0, 'only the practice provider ran');
  assert.ok(all(w.s.db, 'SELECT 1 FROM model_runs').length >= 3);
});

test('the registry holds the fake provider only, and only this runner may go on without a sandbox', async (t) => {
  const w = await world(); t.after(w.close);
  const handle = await w.start({ joinCode: w.code() });
  assert.deepEqual(handle.adapters.kinds(), ['fake']);
  assert.equal(handle.adapters.get('claude-code'), undefined);
  assert.equal(handle.adapters.get('openai-compat'), undefined);
  assert.equal(handle.runner.config.adapters, handle.adapters);
  assert.equal(handle.runner.config.adapter, 'fake');
  assert.deepEqual(handle.runner.config.sandbox, { allowUnsandboxed: true });
  assert.equal(one<any>(w.s.db, 'SELECT name FROM machines').name, 'Sample machine');
});

test('a project with a repository of its own is left alone: nothing runs for it and nothing is reported as done', async (t) => {
  const w = await world(); t.after(w.close);
  const handle = await w.start({ joinCode: w.code() });
  const theirs = makeScratchRepo(join(w.folder, 'theirs'));
  const before = sh(theirs, 'rev-parse', 'refs/heads/main');
  w.seed(handle, { repoUrl: theirs });
  const ended = () => all<any>(w.s.db, "SELECT result FROM jobs WHERE kind='build' AND result IS NOT NULL");
  await until(() => ended().length > 0, 'the build was answered');
  await handle.stop();

  const result = JSON.parse(ended()[0].result);
  assert.equal(result.outcome, 'env_failed');
  assert.match(result.detail, /no "sample-projects-only" provider/);
  assert.equal(stageOf(w) === 'merged', false);
  assert.equal(sh(theirs, 'rev-parse', 'refs/heads/main'), before);
  assert.equal(all(w.s.db, 'SELECT 1 FROM model_runs').length, 0);
  assert.equal(all(w.s.db, 'SELECT 1 FROM check_runs').length, 0);
  assert.equal(existsSync(join(w.folder, 'home', 'repos')), false, 'nothing was cloned');
});

test('no command and no repository address from any kind of job is used as it came', () => {
  const origin = '/sample/origin.git';
  const typed = { cmd: 'touch typed', expect: 'exit0' };
  const project = { id: 'p1', key: 'NT', name: 'Pocket Notes', repo_url: origin, main_branch: 'release' };
  const task = { id: 'N-1;$(x)', title: 't', body: '', hint: null, checks: [typed], files: [], allow_test_edits: false };
  const role = { provider_kind: 'claude-code', model: 'big', tier: 'strong' as const, effort: 'high' as const };
  const jobs = [
    { kind: 'build', project, task, role }, { kind: 'review', project, task, role }, { kind: 'checks', project, task, layers: { full: [typed] } },
    { kind: 'merge', project, task }, { kind: 'role', role_name: 'pm', project, role }, { kind: 'batch', project, checks: [typed] },
    { kind: 'bisect', project, checks: [typed] }, { kind: 'deploy', project, config: { health: 'http://example.invalid', every: 1 } },
  ] as unknown as JobPayload[];
  for (const job of jobs) {
    const kept = keepToSample(job, origin) as any;
    assert.doesNotMatch(JSON.stringify(kept), /touch typed|claude-code|example\.invalid|"big"/, job.kind);
    assert.deepEqual(kept.project, { ...project, main_branch: 'main' }, job.kind);
    // The task's id is part of a shell command, so it holds nothing a shell reads.
    for (const c of kept.task?.checks ?? []) assert.match(c.cmd, /^test -f changes\/[A-Za-z0-9._-]+\.md$/, job.kind);

    const other = keepToSample({ ...job, project: { ...project, repo_url: '/their/own.git' } } as JobPayload, origin) as any;
    assert.equal(other.project.repo_url, null, job.kind);
    assert.notEqual(other.project.key, project.key, job.kind);
    if (other.role) assert.equal(other.role.provider_kind, 'sample-projects-only', job.kind);
  }
});

test('without a join code a folder that has never joined says so', async (t) => {
  const w = await world(); t.after(w.close);
  await assert.rejects(w.start(), /needs a join code/);
  assert.equal(all(w.s.db, 'SELECT 1 FROM machines').length, 0);
});

test('a half-made scratch repository is made again', (t) => {
  const folder = tempDir('vibmngr-scratch-');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  sh(folder, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  const origin = makeScratchRepo(folder);
  assert.deepEqual(sh(origin, 'ls-tree', '--name-only', 'main').split('\n'), ['README.md', 'api.md', 'notes.md', 'shop.md']);
  assert.equal(makeScratchRepo(folder), origin);
  assert.equal(sh(origin, 'rev-list', '--count', 'main'), '1');
});

test('there are twelve different made-up ideas in plain words, counted from 1', () => {
  const ideas = Array.from({ length: 12 }, (_, i) => sampleIdeas(i + 1));
  assert.equal(new Set(ideas).size, 12);
  for (const idea of ideas) {
    assert.match(idea, /^(Shop|Notes app|API): [a-z].*\.$/);
    assert.doesNotMatch(idea, /\b(oracle|gate|lane|runner)\b/i);
  }
  for (const n of [0, 13, 1.5]) assert.throws(() => sampleIdeas(n), RangeError);
});
