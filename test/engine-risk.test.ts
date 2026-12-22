// The risk rules on a change that was built: a sensitive area raises it one stage, so it is reviewed, on the strong tier
// when the rules ask, and the merge is told. The files are the ones the attempt really changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerHome, changedFiles, createWorktree } from '../runner/git.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult, MergePayload, ReviewPayload } from '../shared/runner-api.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'fine' } };
const built = (...files: string[]): JobResult => ({ outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: files });
const AREA = { name: 'login and tokens', globs: ['server/auth/*'] };

interface Options { stage: 'prototype' | 'development' | 'maintained'; risk?: 'low' | 'medium' | 'high'; areas?: { name: string; globs: string[] }[] }

function world(t: test.TestContext, o: Options) {
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock());
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: o.stage });
  s.db.prepare("UPDATE projects SET approvals='[]'").run(); // these tests are about the risk rules; the owner's OK is test/engine-approval.test.ts
  if (o.risk) s.db.prepare('UPDATE tasks SET risk=?').run(o.risk);
  (o.areas ?? [AREA]).forEach((a, i) => s.db.prepare('INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES (?,?,?,?,?)').run(`s${i}`, 'p1', a.name, JSON.stringify(a.globs), i));
  const claim = () => claimWork(ctx, m.machine_id, slots)!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  /** Builds a change of these files and passes its tests; returns the job that comes next. */
  const tested = (...files: string[]) => { finish(claim(), built(...files)); finish(claim(), { outcome: 'passed' }); return claim(); };
  const reasons = () => JSON.parse(one<{ risk_reasons: string }>(s.db, "SELECT risk_reasons FROM tasks WHERE id='N-1'").risk_reasons) as { code: string; tech: string; plain: string }[];
  const mergedText = () => one<{ text_plain: string }>(s.db, "SELECT text_plain FROM events WHERE kind='merged'").text_plain;
  return { db: s.db, claim, finish, tested, reasons, mergedText };
}

test('a Prototype change in a sensitive area is reviewed, then merged by the rules of In development', (t) => {
  const w = world(t, { stage: 'prototype' });
  const review = w.tested('README.md', 'server/auth/login.ts');
  assert.equal(review.payload.kind, 'review');
  assert.equal((review.payload as ReviewPayload).role.tier, 'standard');
  w.finish(review, PASS);
  const merge = w.claim();
  assert.equal((merge.payload as MergePayload).project_stage, 'development');
  w.finish(merge, { outcome: 'merged', sha: 'cafe1234' });
  assert.match(w.mergedText(), /passed its tests and the review/);
  assert.equal(all(w.db, 'SELECT 1 FROM questions').length, 0, 'no approval is asked for');
});

test('a Prototype change outside every sensitive area goes straight to merge, and does not claim a review', (t) => {
  const w = world(t, { stage: 'prototype' });
  const merge = w.tested('README.md', 'server/authors.ts');
  assert.equal(merge.payload.kind, 'merge');
  assert.equal((merge.payload as MergePayload).project_stage, 'prototype');
  w.finish(merge, { outcome: 'merged', sha: 'cafe1234' });
  assert.equal(w.mergedText(), 'Attempt 1 passed its tests, and the change is now part of the project.');
  assert.deepEqual(w.reasons().map((r) => r.code), ['risk_stage_rules']);
});

test('a high-risk In development change in a sensitive area gets a strong review', (t) => {
  const w = world(t, { stage: 'development', risk: 'high' });
  const review = w.tested('server/auth/token.ts').payload as ReviewPayload;
  assert.equal(review.role.tier, 'strong');
  assert.equal(one<{ tier: string }>(w.db, 'SELECT tier FROM attempts').tier, 'standard', 'only the review is raised');
});

test('the strong review is not run on the assignee\'s own weaker model', (t) => {
  for (const [modelTier, want] of [['standard', 'big-model'], ['strong', 'own-model']] as const) {
    const w = world(t, { stage: 'development', risk: 'high' });
    w.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','openai-compat','Own',?,0)").run(JSON.stringify([{ id: 'big-model', tier: 'strong' }]));
    w.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, model_id) VALUES ('e1','p1','engineer','Engineer','v1',?,'own-model')").run(modelTier);
    w.db.prepare("UPDATE tasks SET assignee_person_id='e1', model_tier='standard'").run();
    assert.equal((w.tested('server/auth/token.ts').payload as ReviewPayload).role.model, want, modelTier);
  }
});

test('a task with no risk level counts as medium', (t) => {
  const w = world(t, { stage: 'development' });
  assert.equal((w.tested('server/auth/token.ts').payload as ReviewPayload).role.tier, 'standard');
});

test('the reason is stored in both wordings as soon as the files are known, with no path or glob in the plain one', (t) => {
  const w = world(t, { stage: 'prototype' });
  w.finish(w.claim(), built('server/auth/login.ts'));
  const [reason, ...rest] = w.reasons();
  assert.deepEqual(rest, []);
  assert.equal(reason!.code, 'risk_raised');
  assert.equal(reason!.tech, 'stage prototype raised to development; sensitive "login and tokens" (server/auth/*): server/auth/login.ts');
  assert.equal(reason!.plain, 'This change touches a sensitive area: login and tokens. It is handled with more care, by the rules of the In development stage.');
  assert.doesNotMatch(reason!.plain, /[/\\*]|auth|\.ts/);
});

test('a project with no sensitive areas behaves as before', (t) => {
  const proto = world(t, { stage: 'prototype', areas: [] });
  const merge = proto.tested('server/auth/login.ts');
  assert.equal(merge.payload.kind, 'merge');
  assert.equal((merge.payload as MergePayload).project_stage, 'prototype');

  const dev = world(t, { stage: 'development', risk: 'high', areas: [] });
  const review = dev.tested('server/auth/login.ts');
  assert.equal((review.payload as ReviewPayload).role.tier, 'standard');
  dev.finish(review, PASS);
  assert.equal((dev.claim().payload as MergePayload).project_stage, 'development');
});

test('the merged text says what happened when the areas are edited on the way', (t) => {
  const removed = world(t, { stage: 'prototype' });
  removed.finish(removed.tested('server/auth/login.ts'), PASS);
  const merge = removed.claim();
  removed.db.prepare('DELETE FROM sensitive_areas').run();
  removed.finish(merge, { outcome: 'merged', sha: 'cafe1234' });
  assert.match(removed.mergedText(), /and the review/);

  const added = world(t, { stage: 'prototype', areas: [] });
  const skipped = added.tested('server/auth/login.ts');
  added.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs) VALUES ('s1','p1','login','[\"server/auth/*\"]')").run();
  added.finish(skipped, { outcome: 'merged', sha: 'cafe1234' });
  assert.doesNotMatch(added.mergedText(), /review/);
});

test('a file moved out of a sensitive folder is listed at its old path too, and names are not quoted', async (t) => {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const wt = await createWorktree(new RunnerHome(root), { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' }, 'N-1', 1);
  const commit = () => { sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'change'); return sh(wt.dir, 'rev-parse', 'HEAD'); };
  mkdirSync(join(wt.dir, 'auth'));
  writeFileSync(join(wt.dir, 'auth/login.ts'), 'export const login = () => true;\n');
  const base = commit();
  mkdirSync(join(wt.dir, 'lib'));
  renameSync(join(wt.dir, 'auth/login.ts'), join(wt.dir, 'lib/login.ts'));
  writeFileSync(join(wt.dir, 'auth/nøkkel.ts'), 'export {};\n');
  sh(wt.dir, 'config', 'diff.renames', 'true');
  assert.deepEqual(await changedFiles(wt.dir, base, commit()), ['auth/login.ts', 'auth/nøkkel.ts', 'lib/login.ts']);
});
