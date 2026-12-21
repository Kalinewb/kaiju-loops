import test from 'node:test';
import assert from 'node:assert/strict';
import { followUpTitle } from '../server/engine/review-followups.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import type { ClaimedJob, Finding, JobResult, ReviewVerdict } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const follow = (text: string, path?: string): Finding => ({ severity: 'follow_up', text, ...(path && { path }) });
const verdict = (findings: Finding[], pass = true): ReviewVerdict =>
  ({ pass, blocking: findings.filter((f) => f.severity === 'blocking').length, findings, summary: 'Reviewed.' });

/** A task N-1 whose review job is claimed; `review(v)` reports the verdict. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const claim = () => claimWork(ctx, m.machine_id, slots);
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  finish(claim()!, BUILD_OK);
  finish(claim()!, { outcome: 'passed' });
  const job = claim()!;
  assert.equal(job.payload.kind, 'review');
  const review = (v: ReviewVerdict) => { c.tick(2000); return finish(job, { outcome: 'ok', verdict: v }); };
  return { s, c, ctx, m, review };
}
const created = (db: ReturnType<typeof setup>['db']) => all<any>(db, "SELECT * FROM tasks WHERE source='review' ORDER BY seq");

const WORDS = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango';

test('a 120-character sentence of words is cut at a word and ends in an ellipsis', () => {
  const s = WORDS.slice(0, 120);
  assert.equal(s.length, 120);
  const title = followUpTitle(s);
  assert.ok(title.endsWith('…'));
  assert.ok(title.length <= 80);
  const before = title.slice(0, -1);
  assert.ok(s.startsWith(before));
  assert.equal(s[before.length], ' ', 'the cut falls on a word boundary');
});

test('exactly 80 characters stays unchanged', () => {
  const s = 'word '.repeat(16).trim() + 'abcd';
  const exact = (s + 'x'.repeat(80)).slice(0, 80).replace(/ $/, 'y');
  assert.equal(exact.length, 80);
  assert.equal(followUpTitle(exact), exact);
});

test('81 characters of words is cut', () => {
  const s = ('word '.repeat(30)).slice(0, 81).replace(/ $/, 'x');
  assert.equal(s.length, 81);
  const title = followUpTitle(s);
  assert.ok(title.endsWith('…'));
  assert.ok(title.length <= 80);
});

test('trailing punctuation before the cut is dropped', () => {
  const s = 'a'.repeat(70) + ', ' + 'b'.repeat(30);
  assert.equal(followUpTitle(s), 'a'.repeat(70) + '…');
});

test('a long unbroken word at the start keeps the hard cut at 80 with no ellipsis', () => {
  const s = 'x'.repeat(100) + ' and then some more words';
  assert.equal(followUpTitle(s), 'x'.repeat(80));
});

test('a follow-up task gets the cut title and keeps the whole finding in its body', (t) => {
  const w = world(); t.after(w.s.close);
  const text = WORDS.slice(0, 120);
  w.review(verdict([follow(text)]));
  const made = created(w.s.db)[0];
  assert.equal(made.title, followUpTitle(text));
  assert.ok(made.title.endsWith('…') && made.title.length <= 80);
  assert.equal(made.body, text);
});
