// Finishing the setup while the typed idea is still waiting for a computer says, in the answer, that it was not asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { JobResult } from '../shared/runner-api.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOTE = {
  code: 'start_talk_not_asked',
  tech: 'setup finished while a start talk round was queued: the round is not handed out',
  plain: 'Your idea was not asked, because the setup was finished first. Nothing was spent. To have it built, send it with "+ Idea".',
};

/** A logged-in owner, a ready machine with a working AI provider, and one draft that can be finished. */
async function world(t: test.TestContext, values: Record<string, unknown> = { repo_url: 'https://github.com/someone/thing', name: 'Recipe box' }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  const machineId = joinMachine(s.db, 'Laptop').machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  assert.equal((await s.call('PATCH', `/api/projects/${id}`, values)).status, 200);
  const talk = async (body: object) => {
    const r = await s.call('POST', `/api/projects/${id}/start-talk`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const send = () => talk({ idea: 'A place for my recipes' });
  const finish = () => s.call('POST', `/api/projects/${id}/finish`, {});
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const answer = (result: JobResult) => finishWork(ctx, machineId, claim().id, { result });
  const state = async () => (await s.call('GET', `/api/projects/${id}/start-talk`)).json.state as string;
  return { s, send, talk, finish, claim, answer, state };
}

/** Finishes, and proves the answer is the project alone. */
async function noNote(w: Awaited<ReturnType<typeof world>>) {
  const r = await w.finish();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(!('note' in r.json), JSON.stringify(r.json));
}

test('a queued round: the finish answers with the note in both wordings and a change id', async (t) => {
  const w = await world(t);
  await w.send();
  const r = await w.finish();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.note, NOTE);
  assert.equal(r.json.setup_state, 'ready');
  assert.ok(r.headers.get('x-change-id'));
});

test('no note with no talk', async (t) => noNote(await world(t)));

test('no note with a round a computer has taken', async (t) => {
  const w = await world(t);
  await w.send();
  assert.ok(w.claim());
  await noNote(w);
});

test('no note with open questions', async (t) => {
  const w = await world(t);
  await w.send();
  w.answer({ outcome: 'ok', answer: { questions: ['Who uses it?'], summary: null } });
  assert.equal(await w.state(), 'questions');
  await noNote(w);
});

test('no note with a summary', async (t) => {
  const w = await world(t);
  await w.send();
  w.answer({ outcome: 'ok', answer: { questions: [], summary: { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] } } });
  assert.equal(await w.state(), 'summary');
  await noNote(w);
});

test('no note with a failed round', async (t) => {
  const w = await world(t);
  await w.send();
  w.answer({ outcome: 'error', detail: 'it broke' });
  assert.equal(await w.state(), 'failed');
  await noNote(w);
});

test("no note after 'Take it back'", async (t) => {
  const w = await world(t);
  await w.send();
  await w.talk({ stop: true });
  await noNote(w);
});

test('after Undo of the finish the round is waiting again and a second finish gives the note again', async (t) => {
  const w = await world(t);
  await w.send();
  const first = await w.finish();
  assert.equal((await w.s.call('POST', `/api/undo/${first.headers.get('x-change-id')}`, {})).status, 200);
  assert.equal(await w.state(), 'waiting');
  assert.deepEqual((await w.finish()).json.note, NOTE);
});

test('a refused finish has no note', async (t) => {
  for (const [values, code] of [[{ name: 'Recipe box' }, 'project_needs_repo'], [{ repo_url: 'https://github.com/someone/thing' }, 'project_needs_name']] as const) {
    const w = await world(t, values);
    await w.send();
    const r = await w.finish();
    assert.equal(r.status, 400);
    assert.equal(r.json.code, code);
    assert.ok(!('note' in r.json));
  }
});
