// A finish that left the idea or the answers unsent stays said: GET /api/loops carries the same note for as long as the
// project is set up and its loop was never started, and reading it writes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { LoopEntry } from '../shared/loops.ts';
import type { JobResult } from '../shared/runner-api.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const QUESTIONS: JobResult = { outcome: 'ok', answer: { questions: ['Who uses it?'], summary: null } };
const SUMMARY: JobResult = { outcome: 'ok', answer: { questions: [], summary: { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] } } };

/** A logged-in owner, a ready machine with a working AI provider, and one draft that can be finished and started. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  const machineId = joinMachine(s.db, 'Laptop').machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const values = { repo_url: 'https://github.com/someone/thing', name: 'Recipe box', machine_id: machineId };
  assert.equal((await s.call('PATCH', `/api/projects/${id}`, values)).status, 200);
  const talk = async (body: object) => {
    const r = await s.call('POST', `/api/projects/${id}/start-talk`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const send = () => talk({ idea: 'A place for my recipes' });
  const answer = (result: JobResult) => {
    const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
    finishWork(ctx, machineId, job.id, { result });
  };
  const finish = async () => {
    const r = await s.call('POST', `/api/projects/${id}/finish`, {});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const entry = async () => ((await s.call('GET', '/api/loops')).json.loops as LoopEntry[]).find((l) => l.project_id === id)!;
  return { s, id, send, talk, answer, finish, entry };
}

const absent = (e: LoopEntry) => assert.equal('start_note' in e, false, JSON.stringify(e.start_note));

test('a waiting idea: the list of loops has the note the finish answered, in both wordings', async (t) => {
  const w = await world(t);
  await w.send();
  const { note } = (await w.finish()).json;
  assert.equal(note.code, 'start_talk_not_asked');
  assert.ok(note.tech && note.plain);
  assert.deepEqual((await w.entry()).start_note, note);
});

test('waiting answers: the same', async (t) => {
  const w = await world(t);
  await w.send();
  w.answer(QUESTIONS);
  await w.talk({ answers: ['Me'] });
  const { note } = (await w.finish()).json;
  assert.equal(note.code, 'start_talk_answers_not_sent');
  assert.deepEqual((await w.entry()).start_note, note);
});

test('no start talk, an answered one, and a project still being set up: no note', async (t) => {
  const none = await world(t);
  await none.finish();
  absent(await none.entry());

  const answered = await world(t);
  await answered.send();
  answered.answer(SUMMARY);
  await answered.finish();
  absent(await answered.entry());

  const draft = await world(t);
  await draft.send();
  absent(await draft.entry());
});

test('after the loop was started there is no note, also once it is stopped', async (t) => {
  const w = await world(t);
  await w.send();
  await w.finish();
  const started = await w.s.call('POST', `/api/loops/${w.id}/start`, {});
  assert.equal(started.status, 200, JSON.stringify(started.json));
  absent(started.json);
  absent(await w.entry());
  assert.equal((await w.s.call('POST', `/api/loops/${w.id}/stop`, {})).status, 200);
  absent(await w.entry());
});

test('an Undo of the finish takes the note away, and a second finish brings it back', async (t) => {
  const w = await world(t);
  await w.send();
  const first = await w.finish();
  assert.equal((await w.s.call('POST', `/api/undo/${first.headers.get('x-change-id')}`, {})).status, 200);
  absent(await w.entry());
  const { note } = (await w.finish()).json;
  assert.ok(note);
  assert.deepEqual((await w.entry()).start_note, note);
});

test('reading writes nothing', async (t) => {
  const w = await world(t);
  await w.send();
  await w.finish();
  const written = () => (w.s.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const before = written();
  assert.ok((await w.entry()).start_note);
  assert.equal(written(), before);
});
