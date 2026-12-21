// A held task's status says why it is held, when a cause is recorded on its open held phase; without one it says the held words.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TaskDetail } from '../shared/task-detail.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;
const TOO_BIG = {
  code: 'triage_too_big',
  tech: 'triage: now, but size 13 is above the limit of 8, task is held · size 13, risk low',
  plain: 'This task is too big to build in one go. It needs to be split into smaller tasks, and nothing runs on it meanwhile.',
};

async function seeded(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  return s;
}
const detailStatus = async (s: Awaited<ReturnType<typeof seeded>>, id: string) => {
  const r = await s.call('GET', `/api/tasks/${id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return (r.json as TaskDetail).status;
};

test('a held task with a recorded cause says that cause, not the generic held words', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-2', 2, { stage: 'held' });
  s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES ('ph-1','N-2','p1','held',?,?,?,?)").run(TOO_BIG.code, TOO_BIG.tech, TOO_BIG.plain, T0 + 10 * MIN);
  const got = await detailStatus(s, 'N-2');
  assert.equal(got.tech, TOO_BIG.tech);
  assert.equal(got.plain, TOO_BIG.plain);
  assert.notEqual(got.plain, words('held').plain);
});

test('a held task with no recorded cause says the held words', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-3', 3, { stage: 'held' });
  const w = words('held');
  assert.deepEqual(await detailStatus(s, 'N-3'), { tech: w.tech, plain: w.plain });
});

test('the plain text of a held task with a cause has no id, command or model name', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-2', 2, { stage: 'held' });
  s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES ('ph-1','N-2','p1','held',?,?,?,?)").run(TOO_BIG.code, TOO_BIG.tech, TOO_BIG.plain, T0 + 10 * MIN);
  const { plain } = await detailStatus(s, 'N-2');
  assert.doesNotMatch(plain, /\bN-\d+\b/);
  assert.doesNotMatch(plain, /npm|node |git |sh -c|\/|--/);
  assert.doesNotMatch(plain, /claude|gpt|gemini|sonnet|opus|haiku|codex|llama/i);
});
