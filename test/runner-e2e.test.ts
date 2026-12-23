// The Phase 0 exit test: a runner, over real HTTP, with the fake provider and a temporary git repository with a bare
// remote, walks a task from ready to merged and leaves its trace in the database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import type { StreamMessage } from '../shared/api.ts';
import { makeRemote, remoteMain, sh, tempDir } from './helpers/git.ts';
import { addTask, all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { SPLIT_SCHEMA } from '../server/engine/roles/split.ts';

const CHECKS = [{ cmd: 'test -f built.txt', expect: 'exit0' }, { cmd: 'cat built.txt', expect: 'contains:built by the fake provider' }];
const GOOD = { files: [{ path: 'built.txt', content: 'built by the fake provider\n' }], commit: 'Add built.txt', usage: { tokensIn: 900, tokensOut: 120, tokensCache: 40, costUsd: 0.42 } };
const BAD = { files: [{ path: 'wrong.txt', content: 'not what the check wants\n' }], commit: 'Add the wrong file' };
const script = (s: object) => `Make built.txt.\nFAKE-SCRIPT: ${JSON.stringify(s)}`;

async function world(o: { body?: string; maxAttempts?: number } = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const net = { down: false, afterClaim: undefined as undefined | (() => void) };
  const flaky: typeof fetch = async (input, init) => {
    if (net.down) throw new TypeError('fetch failed');
    const res = await fetch(input, init);
    if (String(input).endsWith('/claim') && net.afterClaim) { const text = await res.clone().text(); if (JSON.parse(text).job) net.afterClaim(); }
    return res;
  };
  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', adapters: registryOf([fakeAdapter]), name: 'Test laptop', pollMs: 20, fetch: flaky };
  // The sandbox has its own tests (test/runner-sandbox-wiring.test.ts), and not every machine can start one.
  config.sandbox = { available: () => false, allowUnsandboxed: true };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, checks: CHECKS, body: o.body ?? script(GOOD), maxAttempts: o.maxAttempts });
  const heard: StreamMessage[] = [];
  s.hub.subscribe((e) => heard.push(e.message));
  const runner = new Runner(config);
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  const runAll = async (limit = 20) => { let n = 0; while (n < limit && await runner.runOnce()) n++; return n; };
  return { s, remote, home, config, runner, heard, machineId, net, close, runAll };
}

const task = (w: { s: ReturnType<typeof setup> }) => one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");

test('a runner walks one task from ready to merged, and the database says what happened', async (t) => {
  const w = await world(); t.after(w.close);
  const started = Date.now();
  w.runner.begin();
  for (let i = 0; i < 1500 && task(w).stage !== 'merged'; i++) await new Promise((r) => setTimeout(r, 20));
  await w.runner.stop();
  assert.equal(task(w).stage, 'merged', 'the task was merged within 30 seconds');

  // The task, and the commit that is now on the project's main line.
  const row = task(w);
  assert.match(row.merged_sha, /^[0-9a-f]{40}$/); assert.ok(row.merged_at >= started);
  assert.equal(remoteMain(w.remote.remote), row.merged_sha);
  assert.equal(sh(w.remote.remote, 'show', 'refs/heads/main:built.txt'), 'built by the fake provider');
  assert.equal(sh(w.remote.remote, 'rev-parse', 'refs/heads/main^'), w.remote.seed);
  assert.equal(row.attempts_count, 0, 'no failed attempts');

  // One attempt, merged.
  const attempts = all<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].outcome, 'merged'); assert.equal(attempts[0].counted, 1); assert.equal(attempts[0].branch, 'loop/N-1-a1'); assert.equal(attempts[0].head_sha, row.merged_sha);
  assert.equal(attempts[0].machine_id, w.machineId); assert.deepEqual(JSON.parse(attempts[0].files_changed), ['built.txt']); assert.equal(JSON.parse(attempts[0].review_verdict).pass, true);

  // The phases follow each other with no gap, and every wait has its cause.
  const phases = all<any>(w.s.db, "SELECT * FROM phases WHERE task_id='N-1' ORDER BY started_at, rowid");
  assert.deepEqual(phases.map((p) => p.phase), ['waiting_start', 'building', 'waiting_tests', 'tests', 'review', 'merging']);
  for (let i = 1; i < phases.length; i++) assert.equal(phases[i].started_at, phases[i - 1].ended_at, `no gap between ${phases[i - 1].phase} and ${phases[i].phase}`);
  assert.ok(phases.at(-1).ended_at, 'nothing is left open');
  for (const p of phases.filter((x) => x.phase.startsWith('waiting_'))) { assert.ok(p.cause_code); assert.ok(p.cause_tech); assert.ok(p.cause_plain); assert.equal(p.cause_plain_by, 'template'); }

  // What the models cost: one run for the build, one for the review.
  const runs = all<any>(w.s.db, 'SELECT * FROM model_runs ORDER BY started_at, rowid');
  assert.deepEqual(runs.map((r) => r.role), ['build', 'review']);
  assert.equal(runs[0].cost_usd, 0.42); assert.equal(runs[0].tokens_in, 900); assert.equal(runs[0].tokens_out, 120); assert.equal(runs[0].tokens_cache, 40); assert.equal(runs[0].state, 'ok');
  assert.ok(runs[1].cost_usd > 0 && runs[1].tokens_in > 0 && runs[1].tokens_out > 0);
  for (const r of runs) { assert.equal(r.task_id, 'N-1'); assert.equal(r.attempt_id, attempts[0].id); assert.ok(r.job_id); assert.equal(r.model_id, 'fake-standard'); }

  // The checks that ran.
  const checks = all<any>(w.s.db, 'SELECT * FROM check_runs ORDER BY rowid');
  assert.deepEqual(checks.map((c) => [c.cmd, c.ok, c.exit]), [['test -f built.txt', 1, 0], ['cat built.txt', 1, 0]]);
  for (const c of checks) { assert.equal(c.layer, 'own'); assert.match(c.tree_sha, /^[0-9a-f]{40}$/); assert.ok(c.duration_ms >= 0); assert.equal(c.attempt_id, attempts[0].id); }

  // The team's moves, in both wordings.
  const events = all<any>(w.s.db, 'SELECT * FROM events ORDER BY at, rowid');
  assert.deepEqual(events.map((e) => e.kind), ['assigned', 'merged']);
  for (const e of events) { assert.ok(e.text_tech && e.text_plain); assert.notEqual(e.text_tech, e.text_plain); assert.equal(e.text_plain_by, 'template'); assert.equal(e.actor_kind, 'runner'); assert.equal(e.actor_id, w.machineId); }
  assert.match(events[1].text_tech, /^merged [0-9a-f]{12} on attempt 1$/);

  // Four jobs, each done once; their logs are on the server.
  const jobs = all<any>(w.s.db, 'SELECT * FROM jobs ORDER BY created_at, rowid');
  assert.deepEqual(jobs.map((j) => [j.kind, j.state]), [['build', 'done'], ['checks', 'done'], ['review', 'done'], ['merge', 'done']]);
  for (const j of jobs.filter((x) => x.kind !== 'review')) assert.ok(existsSync(join(w.s.dir, 'logs', j.id, 'job.log')), `${j.kind} left a log`);
  assert.match(readFileSync(join(w.s.dir, 'logs', jobs[0].id, 'job.log'), 'utf8'), /committed/);
  assert.doesNotMatch(readdirSync(join(w.s.dir, 'logs')).map((j) => readFileSync(join(w.s.dir, 'logs', j, 'job.log'), 'utf8')).join('\n'), /vmr_/);

  // The open screens were told.
  assert.ok(w.heard.some((m) => m.topic === 'tasks' && m.project === 'N'), 'a "tasks" message went out');
  assert.ok(w.heard.some((m) => m.topic === 'events'));
  // The machine, the job's files and the runner's folders.
  assert.equal(existsSync(join(w.home, 'worktrees', 'N', 'N-1-a1')), false, 'the worktree was removed after the merge');
  assert.equal(readFileSync(join(w.home, 'token'), 'utf8').startsWith('vmr_'), true);
  assert.equal(w.runner.client.pending(), 0);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, 'ready');
});

test('a failing check sends the task back to ready with a fail text in both wordings, and the attempt is kept for 14 days', async (t) => {
  const w = await world({ body: script(BAD) }); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true, 'the build'); assert.equal(await w.runner.runOnce(), true, 'the test run');
  const row = task(w);
  assert.equal(row.stage, 'ready'); assert.equal(row.attempts_count, 1); assert.equal(row.merged_sha, null);
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'checks_failed'); assert.equal(a.counted, 1); assert.equal(a.fail_code, 'checks_failed'); assert.equal(a.fail_plain_by, 'template');
  assert.equal(a.fail_tech, 'Attempt 1 failed: test -f built.txt (exit 1)');
  assert.match(a.fail_plain, /^Attempt 1 built the change, but the tests did not pass/); assert.doesNotMatch(a.fail_plain, /built\.txt|exit/);
  assert.equal(all(w.s.db, 'SELECT 1 FROM check_runs WHERE ok=0').length, 1);
  assert.equal(remoteMain(w.remote.remote), w.remote.seed, 'nothing reached the main line');
  // The runner kept the discarded commits and cleaned up.
  const repo = join(w.home, 'repos', 'N');
  assert.match(sh(repo, 'for-each-ref', '--format=%(refname)', 'refs/attempts'), /^refs\/attempts\/N-1\/\d+$/);
  assert.equal(existsSync(join(w.home, 'worktrees', 'N', 'N-1-a1')), false);
  assert.equal(one<any>(w.s.db, 'SELECT phase FROM phases WHERE ended_at IS NULL').phase, 'waiting_start');
  assert.ok(all<any>(w.s.db, 'SELECT kind FROM events').some((e) => e.kind === 'moved'));
});

test('after the third attempt a question is asked instead of a fourth attempt', async (t) => {
  const w = await world({ body: script(BAD) }); t.after(w.close);
  assert.equal(await w.runAll(), 6, 'three builds and three test runs, then nothing more to claim');
  const row = task(w);
  assert.equal(row.stage, 'held'); assert.equal(row.attempts_count, 3);
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 3, 'no fourth attempt');
  assert.deepEqual(all<any>(w.s.db, 'SELECT n, outcome, counted FROM attempts ORDER BY n').map((r) => ({ ...r })), [1, 2, 3].map((n) => ({ n, outcome: 'checks_failed', counted: 1 })));
  const q = one<any>(w.s.db, 'SELECT * FROM questions');
  assert.equal(q.state, 'open'); assert.equal(q.task_id, 'N-1'); assert.equal(q.kind, 'question'); assert.equal(q.body_code, 'question_attempts_cap');
  assert.ok(q.body_tech && q.body_plain); assert.match(q.body_plain, /tried 3 times/); assert.ok(JSON.parse(q.choices).length >= 2);
  assert.equal(await w.runner.runOnce(), false);
  assert.ok(w.heard.some((m) => m.topic === 'questions'));
  // The third attempt used the next tier up, and the next engineer was told what failed the time before.
  assert.equal(one<any>(w.s.db, 'SELECT tier FROM attempts WHERE n=3').tier, 'strong');
  assert.ok(all<any>(w.s.db, 'SELECT kind FROM events').some((e) => e.kind === 'escalated'));
  assert.equal(all(w.s.db, 'SELECT 1 FROM model_runs WHERE role=?', 'build').length, 3);
});

test('a lease that expires marks the job and the attempt lost, not counted, and the work starts again and merges', async (t) => {
  const w = await world(); t.after(w.close);
  await w.runner.connect();
  const claimed = await w.runner.client.claim({ free_engineer_slots: 1, free_test_slots: 1 });
  assert.equal(claimed.job?.payload.kind, 'build');
  const jobId = claimed.job!.id;
  // The machine goes to sleep: no heartbeat for longer than a lease.
  const lost = expireLeases(w.s.app.engine, Date.now() + 130_000);
  assert.deepEqual(lost.map((j) => j.id), [jobId]);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM jobs WHERE id=?', jobId).state, 'lost');
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'lost'); assert.equal(a.counted, 0); assert.ok(a.ended_at);
  assert.match(a.fail_tech, /lease expired/); assert.ok(a.fail_plain);
  assert.equal(task(w).stage, 'ready'); assert.equal(task(w).attempts_count, 0);
  const asleep = one<any>(w.s.db, 'SELECT * FROM phases WHERE ended_at IS NULL');
  assert.equal(asleep.phase, 'asleep'); assert.match(asleep.cause_plain, /Test laptop has not answered since/); assert.ok(asleep.cause_tech);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, 'asleep');
  // It wakes up and reports the old job: ignored, nothing moves.
  await w.runner.client.finish(jobId, { result: { outcome: 'ok', head_sha: 'abc1234', files_changed: [] } });
  assert.equal(task(w).stage, 'ready');
  // And then it carries on: attempt 2 merges.
  assert.ok(await w.runAll() >= 4);
  assert.equal(task(w).stage, 'merged');
  assert.deepEqual(all<any>(w.s.db, 'SELECT n, outcome, counted FROM attempts ORDER BY n').map((r) => ({ ...r })), [{ n: 1, outcome: 'lost', counted: 0 }, { n: 2, outcome: 'merged', counted: 1 }]);
  assert.equal(task(w).attempts_count, 0, 'the lost attempt never counted against the task');
});

test('while the server is unreachable the runner finishes its job, keeps its reports in the spool, and sends them when it is back', async (t) => {
  const w = await world(); t.after(w.close);
  w.net.afterClaim = () => { w.net.down = true; };
  assert.equal(await w.runner.runOnce(), true, 'the build ran to its end without the server');
  assert.equal(task(w).stage, 'building', 'the server has heard nothing yet');
  assert.equal(w.runner.client.pending() >= 2, true);
  assert.ok(readdirSync(join(w.home, 'spool')).some((f) => f.endsWith('.jsonl')));
  await assert.rejects(w.runner.claimOne(), /did not answer/, 'nothing new is claimed while the server is away');
  w.net.down = false; w.net.afterClaim = undefined;
  assert.equal(await w.runner.client.flush(), true);
  assert.equal(w.runner.client.pending(), 0);
  assert.equal(task(w).stage, 'tests', 'the finish was replayed in order after its events');
  assert.equal(all(w.s.db, 'SELECT 1 FROM model_runs').length, 1);
  assert.ok(existsSync(join(w.s.dir, 'logs')));
  // Replaying the same spool again would change nothing: the finish is ignored.
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 1);
});

test('a task that needs an answer holds in held with a question, and a project with no provider says so instead of guessing', async (t) => {
  const w = await world({ body: script({ needsYou: 'Which database should this use?', commit: false, files: [] }) }); t.after(w.close);
  assert.equal(await w.runAll(), 1);
  assert.equal(task(w).stage, 'held');
  const q = one<any>(w.s.db, 'SELECT * FROM questions');
  assert.match(q.body_tech, /Which database should this use\?/); assert.match(q.body_plain, /cannot go on without an answer/);
  assert.equal(one<any>(w.s.db, 'SELECT outcome FROM attempts').outcome, 'needs_you');
  assert.equal(task(w).attempts_count, 0);
});

test('with no default provider on the machine the job is an environment failure that does not count', async (t) => {
  const w = await world(); t.after(w.close);
  const bare = new Runner({ ...w.config, adapter: null });
  assert.equal(await bare.runOnce(), true);
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'env_failed'); assert.equal(a.counted, 0); assert.match(a.fail_tech, /No provider/);
  assert.equal(task(w).stage, 'ready'); assert.equal(task(w).attempts_count, 0);
  await bare.stop();
});

test('two ready tasks that touch different files both get built; one that overlaps waits for the first', async (t) => {
  const w = await world(); t.after(w.close);
  w.s.db.prepare("UPDATE tasks SET files='[\"src/**\"]' WHERE id='N-1'").run();
  addTask(w.s.db, 'N-2', 2, { checks: CHECKS, body: script(GOOD), files: ['src/other.ts'], title: 'Overlaps the first' });
  w.s.db.prepare('UPDATE machines SET engineer_slots=2').run();
  const r2 = new Runner({ ...w.config, engineerSlots: 2 });
  const first = await r2.claimOne(); assert.ok(first);
  assert.equal(await r2.claimOne(), null, 'N-2 overlaps N-1, so it is not given out');
  assert.equal(one<any>(w.s.db, "SELECT phase FROM phases WHERE task_id='N-2' AND ended_at IS NULL").phase, 'waiting_overlap');
  await first.done; await r2.stop();
});

test('a task that fails three builds is split by the product manager through a real runner, and both parts merge', async (t) => {
  const w = await world({ body: script(BAD) }); t.after(w.close);
  w.s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Practice provider',?,?)")
    .run(JSON.stringify([{ id: 'fake-strong', tier: 'strong', label: 'S' }]), Date.now());
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',1)").run();
  const kids = () => all<any>(w.s.db, "SELECT * FROM tasks WHERE parent_id='N-1' ORDER BY seq");
  // The person's provider is Claude Code on paper; on this machine the fake adapter answers for that kind.
  const seen: any[] = [];
  const spy = { ...fakeAdapter, kind: 'claude-code', run: async (r: any) => { const res = await fakeAdapter.run(r); if (r.output?.schema?.properties?.can_split) seen.push({ access: r.access, schema: r.output.schema, dirty: sh(r.cwd, 'status', '--porcelain'), head: sh(r.cwd, 'rev-parse', 'HEAD'), res }); return res; } };
  const runner = new Runner({ ...w.config, adapters: registryOf([fakeAdapter, spy]) });
  runner.begin();
  for (let i = 0; i < 1500 && !(kids().length === 2 && kids().every((k) => k.stage === 'merged')); i++) await new Promise((r) => setTimeout(r, 20));
  await runner.stop();
  assert.equal(task(w).stage, 'dropped'); assert.equal(all(w.s.db, 'SELECT 1 FROM questions').length, 0, 'no question was asked');
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-1' AND phase='held' AND cause_code='split_waiting'").length, 1, 'the task held in split_waiting');
  const job = one<any>(w.s.db, "SELECT * FROM jobs WHERE kind='role'");
  assert.equal(job.state, 'done'); assert.equal(JSON.parse(job.payload).role_name, 'split'); assert.equal(seen.length, 1, 'one split run');
  assert.deepEqual(seen[0].schema, SPLIT_SCHEMA); assert.notEqual(seen[0].access.mode, 'write', 'the split run may not write');
  assert.equal(seen[0].dirty, '', 'no file was made in its worktree'); assert.equal(seen[0].head, w.remote.seed, 'no commit was made in it');
  assert.equal(seen[0].res.structured.children.length, 2, 'the fake provider\'s default answer: two parts');
  assert.equal(all(w.s.db, "SELECT 1 FROM attempts WHERE task_id='N-1'").length, 3, 'the split run made no attempt');
  assert.equal(all(w.s.db, "SELECT 1 FROM events WHERE kind='split' AND task_id='N-1'").length, 1);
  assert.deepEqual(kids().map((k) => [k.id, k.source, k.stage]), [['N-2', 'pm', 'merged'], ['N-3', 'pm', 'merged']]);
  // The fake provider's default build names its file after the run, not after the part's planned files, so the proof is one new file per part.
  const added = sh(w.remote.remote, 'diff', '--name-only', w.remote.seed, 'refs/heads/main').split('\n').filter(Boolean);
  assert.equal(added.length, 2, 'each part put one file on the main line'); assert.ok(added.every((f) => /^fake-.*\.txt$/.test(f)), added.join());
  assert.equal(sh(w.remote.remote, 'rev-list', '--count', `${w.remote.seed}..refs/heads/main`), '2', 'two commits, one for each part');
  assert.deepEqual(all<any>(w.s.db, "SELECT outcome FROM attempts WHERE task_id<>'N-1'").map((a) => a.outcome), ['merged', 'merged']);
  for (const p of all<any>(w.s.db, "SELECT * FROM phases WHERE phase LIKE 'waiting\\_%' ESCAPE '\\' OR phase='held'")) assert.ok(p.cause_code && p.cause_tech && p.cause_plain, `${p.phase} has its cause`);
});
