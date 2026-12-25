// The answer to bad feedback does not promise shaping that cannot happen: it says why the task waits, as an idea does.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import { T0, clock, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const PROMISE = words('feedback_saved_bad').plain;

/** A finished project N with a merged task N-1, its loop in the given state, on a computer that answers. */
async function world(t: TestContext, state: 'setting_up' | 'running' | 'stopped') {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged', merged_at=? WHERE id='N-1'").run(T0);
  s.db.exec("UPDATE projects SET setup_state='ready'");
  s.db.prepare('UPDATE loops SET state=?').run(state);
  s.db.prepare("UPDATE machines SET state='ready', last_seen_at=?").run(T0);
  const send = async (path: string, body: unknown) => {
    const r = await s.call('POST', path, body);
    assert.equal(r.status, 201);
    return r.json;
  };
  const bad = (about: unknown = { kind: 'task', id: 'N-1' }) => send('/api/feedback', { verdict: 'bad', about, note: 'Too slow' });
  const idea = () => send('/api/ideas', { text: 'Export the notes', project: 'N' });
  return { ...s, bad, idea };
}

test('(1) a project whose loop was never started says why the task waits, tech and plain', async (t) => {
  const w = await world(t, 'setting_up');
  const idea = await w.idea();
  for (const about of [{ kind: 'task', id: 'N-1' }, { kind: 'last' }]) {
    const r = await w.bad(about);
    assert.equal(r.note.code, 'idea_saved_waiting');
    assert.equal(r.text, r.note.plain);
    assert.equal(r.note.plain, idea.note.plain);
    assert.ok(r.note.plain.startsWith(`${words('idea_saved_waiting').plain} `), r.note.plain);
    // The technical wording names the idea this feedback made, then the same reason as an idea's.
    const made = w.db.prepare('SELECT source_ref FROM tasks ORDER BY seq DESC LIMIT 1').get()!.source_ref as string;
    const taskId = w.db.prepare('SELECT id FROM tasks ORDER BY seq DESC LIMIT 1').get()!.id as string;
    const ideaTaskId = w.db.prepare('SELECT id FROM tasks WHERE source_ref=?').get(idea.id)!.id as string;
    assert.equal(r.note.tech, idea.note.tech.replace(idea.id, made).replace(ideaTaskId, taskId));
  }
});

test('(2) a running project keeps the usual sentence', async (t) => {
  const w = await world(t, 'running');
  const r = await w.bad();
  assert.deepEqual(r, { id: r.id, text: PROMISE });
});

test('(3) a computer that is away is named instead of the promise', async (t) => {
  const w = await world(t, 'running');
  w.db.prepare("UPDATE machines SET state='asleep'").run();
  const r = await w.bad();
  assert.equal(r.note.code, 'idea_saved_away');
  assert.equal(r.text, r.note.plain);
  assert.ok(r.note.tech);
});

test('(4) a paused loop says the task is built once the loop runs', async (t) => {
  const w = await world(t, 'stopped');
  const r = await w.bad();
  assert.equal(r.note.code, 'idea_saved_paused');
  assert.equal(r.text, r.note.plain);
  assert.notEqual(r.text, PROMISE);
});

test('(5) feedback with no project, and good feedback, are answered as before', async (t) => {
  const w = await world(t, 'setting_up');
  const screen = await w.bad({ kind: 'screen', name: 'the figures' });
  assert.deepEqual(screen, { id: screen.id, text: words('feedback_saved_bad_no_project').plain });
  const good = await w.call('POST', '/api/feedback', { verdict: 'good', about: { kind: 'last' } });
  assert.deepEqual(good.json, { id: good.json.id, text: words('feedback_saved_good').plain });
});
