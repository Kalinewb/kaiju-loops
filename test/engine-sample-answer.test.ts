// Answering a question of a sample project that stands still says that nothing more happens, and why. No other reply does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addLiveSample } from '../server/engine/sample-live.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import { addSampleTalk } from '../server/engine/sample-talk.ts';
import { seedPresets } from '../server/presets-seed.ts';
import type { OpenQuestion } from '../shared/questions.ts';
import { joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const SHOP = 'sample-northwind-shop';
const NOTE = {
  tech: 'answer stored; the project is sample data with no machine that works on it, so no job follows',
  plain: 'This was an example question. No team works on this sample project, so nothing more happens.',
};

async function served(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  addSampleTalk(s.db, NOW);
  const open = async (): Promise<OpenQuestion[]> => (await s.call('GET', '/api/questions')).json.questions;
  const answer = async (q: { id: string }, choice: string) => {
    const r = await s.call('POST', `/api/questions/${q.id}/answer`, { choice });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as { ok: true; changeId: string | null; note?: { tech: string; plain: string } };
  };
  const stateOf = (q: { id: string }) => one<{ state: string }>(s.db, 'SELECT state FROM questions WHERE id=?', q.id).state;
  return { s, open, answer, stateOf };
}

/** A question put straight into the database, for a project that has none of its own. */
function ask(db: Parameters<typeof one>[0], id: string, projectId: string) {
  db.prepare("INSERT INTO questions (id, project_id, kind, body_code, body_tech, body_plain, choices, state, created_at) VALUES (?,?,'question','x','x','Go on?',?,'open',?)")
    .run(id, projectId, JSON.stringify([{ label: 'Yes', action: 'yes' }]), NOW);
  return { id };
}

test('an answer to an example question, or to one that holds a sample task, says nothing more happens', async (t) => {
  const { s, open, answer, stateOf } = await served(t);
  const mine = (await open()).filter((q) => q.project === 'Northwind Shop');
  const own = mine.filter((q) => q.taskId === null);
  const holding = mine.find((q) => q.taskId !== null)!;
  const cases = [
    [own.find((q) => q.kind === 'question')!, 'Make all three'],
    [own.find((q) => q.kind === 'out_of_reach')!, 'Try again'],
    [holding, 'I answered it'], // the same as trying again: the held task goes back in the queue
  ] as const;
  const stage = () => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', holding.taskId).stage;
  for (const [q, choice] of cases) {
    const reply = await answer(q, choice);
    assert.deepEqual(reply.note, NOTE, choice);
    assert.ok(reply.changeId, choice);
    assert.equal(stateOf(q), 'answered');
    if (q === holding) assert.equal(stage(), 'ready');
    assert.equal((await s.call('POST', `/api/undo/${reply.changeId}`, {})).status, 200);
    assert.equal(stateOf(q), 'open', `${choice} is taken back`);
    assert.equal(stage(), 'held');
  }
});

test('a dismiss, also one chosen as an answer, has no note', async (t) => {
  const { s, open } = await served(t);
  const mine = (await open()).filter((q) => q.project === 'Northwind Shop' && q.taskId === null);
  const byChoice = mine.find((q) => q.choices.some((c) => c.action === 'dismiss'))!;
  const byButton = mine.find((q) => q.id !== byChoice.id)!;
  const chosen = await s.call('POST', `/api/questions/${byChoice.id}/answer`, { choice: byChoice.choices.find((c) => c.action === 'dismiss')!.label });
  const dismissed = await s.call('POST', `/api/questions/${byButton.id}/dismiss`, {});
  for (const r of [chosen, dismissed]) {
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal('note' in r.json, false);
  }
});

test('a real project has no note', async (t) => {
  const { s, answer } = await served(t);
  seedPresets(s.db);
  seedProject(s.db, joinMachine(s.db).machine_id);
  assert.equal('note' in await answer(ask(s.db, 'real', 'p1'), 'Yes'), false);
});

test('the live sample project on its live machine has no note', async (t) => {
  const { s, answer } = await served(t);
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-live-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(addLiveSample(s.db, dir, NOW), true);
  assert.equal('note' in await answer(ask(s.db, 'live', 'sample-pocket-notes'), 'Yes'), false);
});

test('a sample project moved to a real machine has no note', async (t) => {
  const { s, open, answer } = await served(t);
  s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(joinMachine(s.db).machine_id, SHOP);
  const q = (await open()).find((x) => x.project === 'Northwind Shop' && x.taskId === null && x.kind === 'question')!;
  assert.equal('note' in await answer(q, 'Make all three'), false);
});
