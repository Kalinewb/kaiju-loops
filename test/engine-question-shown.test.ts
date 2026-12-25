// The question an engineer asks is said on its "Needs you" card, in plain words too, so a person in Simple mode can
// answer it without opening the technical detail.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { Hono } from 'hono';
import { claimWork } from '../server/engine/claim.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import { finishWork } from '../server/engine/report.ts';
import { openDb } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { questionRoutes } from '../server/routes/questions.ts';
import type { OpenQuestion } from '../server/routes/questions.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { NeedsYou } = await import('../web/src/screens/now/NeedsYou.tsx');

const REFUNDS = 'Should refunds go back to the card, or become shop credit?';
const START = 'Attempt 1 cannot go on without an answer from you.';

async function listed(t: TestContext, ctx: ReturnType<typeof makeCtx>, s: ReturnType<typeof setup>): Promise<OpenQuestion[]> {
  const app = new Hono<Env>();
  createGuard(app, { db: s.db, auth: s.auth });
  questionRoutes(app, ctx);
  const token = await s.makeToken('operate', 'Phone');
  const res = await app.request('http://localhost/api/questions', {
    headers: { 'x-forwarded-for': '192.168.1.5', authorization: `Bearer ${token}` },
  }, { incoming: { socket: { remoteAddress: '192.168.1.5' } } });
  assert.equal(res.status, 200);
  return (await res.json() as { questions: OpenQuestion[] }).questions;
}

/** A build that ends with the engineer asking `question`, on a fresh task. */
async function asked(t: TestContext, question: string) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  c.tick();
  finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'needs_you', files_changed: [], question } });
  const questions = await listed(t, ctx, s);
  assert.equal(questions.length, 1);
  return { db: s.db, card: questions[0]! };
}

test('the plain wording of the card holds the whole question', async (t) => {
  const { card } = await asked(t, REFUNDS);
  assert.equal(card.body.plain, `${START} It asks: ${REFUNDS}`);
  assert.equal(card.body.plain.includes('waiting under'), false);
});

test('the history line and the attempt keep the needs_you wording', async (t) => {
  const { db } = await asked(t, REFUNDS);
  const want = words('needs_you', { n: 1, question: REFUNDS });
  const event = { ...one<{ text_tech: string; text_plain: string }>(db, "SELECT text_tech, text_plain FROM events WHERE kind='question'") };
  assert.deepEqual(event, { text_tech: want.tech, text_plain: want.plain });
  const attempt = { ...one<{ fail_code: string; fail_plain: string }>(db, 'SELECT fail_code, fail_plain FROM attempts') };
  assert.deepEqual(attempt, { fail_code: 'needs_you', fail_plain: want.plain });
});

test('the technical wording of the card is that of needs_you', async (t) => {
  const { card } = await asked(t, REFUNDS);
  assert.equal(card.body.tech, words('needs_you', { n: 1, question: REFUNDS }).tech);
});

test('the question reads as one line that ends like a sentence, and is never shortened', () => {
  const plain = (q?: string) => words('question_engineer_asks', { n: 1, asked: q }).plain;
  assert.equal(plain('Which of these?\n\n  The first\r\n\tor the second?'), `${START} It asks: Which of these? The first or the second?`);
  assert.equal(plain('Tell me which database to use'), `${START} It asks: Tell me which database to use.`);
  assert.equal(plain('Stop!'), `${START} It asks: Stop!`);
  const long = `${'a'.repeat(1999)}?`;
  assert.equal(plain(long), `${START} It asks: ${long}`);
  for (const none of [undefined, '', '  \n ']) assert.equal(plain(none), `${START} What it asked was not recorded.`);
});

test('the sample data shows what its engineers asked', (t) => {
  const db = openDb(':memory:'); t.after(() => db.close());
  seedPresets(db);
  const now = new Date(2031, 4, 14, 12, 0).getTime();
  addSampleProjects(db, now);
  addSampleBoard(db, now);
  const bodies = (db.prepare("SELECT body_plain FROM questions WHERE body_code='question_engineer_asks'").all() as { body_plain: string }[]).map((r) => r.body_plain);
  assert.equal(bodies.length, 2);
  for (const q of [REFUNDS, 'How many years should payment records be kept?']) assert.ok(bodies.some((b) => b.endsWith(`It asks: ${q}`)), q);
});

test('Simple: the card shows the question without pressing anything, and markup in it as characters', async (t) => {
  const question = 'Should the title be <b>bold</b>?';
  const { card } = await asked(t, question);
  const m = await mount(t, () => createElement(NeedsYou, { questions: [card], onAnswer: () => {}, onDismiss: () => {} }), { me: null });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  assert.ok(m.view().includes(`It asks: ${question}`), m.view());
  assert.equal((m.box.all() as Node_[]).some((n) => n.nodeName === 'B'), false);
});
