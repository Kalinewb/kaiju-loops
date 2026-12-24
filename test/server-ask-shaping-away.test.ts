// GET /api/ask?q=waiting: a task to be shaped with no recorded wait waits when its computer is away, so Ask counts it
// instead of saying that nothing is waiting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import { waitingLead } from '../shared/ask.ts';
import type { AskAnswer } from '../shared/ask.ts';
import type { Words } from '../shared/api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const both = ({ tech, plain }: Words) => ({ tech, plain });

/** A running loop on a sleeping computer and no task yet. */
async function world(t: test.TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const { machine_id: machine } = joinMachine(s.db);
  seedProject(s.db, machine);
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  await s.login();
  const sleep = (id: string = machine) => s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(c.now - 20 * 60_000, id);
  sleep();
  let seq = 0;
  const triage = (project = 'p1') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { stage: 'triage' });
    s.db.prepare('UPDATE tasks SET project_id=? WHERE id=?').run(project, id);
    return id;
  };
  const get = async (url: string) => {
    const r = await s.call('GET', url);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const ask = async (query = ''): Promise<AskAnswer> => get(`/api/ask?q=waiting&since=0${query}`);
  const detail = async (id: string): Promise<Words> => (await get(`/api/tasks/${id}`)).status;
  return { s, c, machine, sleep, triage, ask, detail };
}

const listed = (a: AskAnswer) => a.groups.flatMap((g) => g.tasks.map((x) => x.id)).sort();

test('a task to be shaped on a computer that is away is counted, with what its detail says', async (t) => {
  const w = await world(t);
  const id = w.triage();
  const a = await w.ask();
  assert.deepEqual(both(a.lead), both(waitingLead(1)));
  assert.equal(a.lead.plain, '1 task is waiting.');
  assert.deepEqual(a.groups.map((g) => g.count), [1]);
  assert.match(a.groups[0].text.plain, /Laptop/);
  assert.deepEqual(both(a.groups[0].text), both(await w.detail(id)));
});

test('it shares the group of a task of its project that waits for the product manager', async (t) => {
  const w = await world(t);
  w.triage();
  const id = w.triage();
  setPhase(w.s.db, { id, project_id: 'p1' }, { phase: 'waiting_start', cause: { code: 'waiting_pm', params: {} } }, w.c.now);
  const a = await w.ask();
  assert.deepEqual(a.groups.map((g) => g.count), [2]);
});

test('after the computer answers again it is no longer listed, and the computer is not named', async (t) => {
  const w = await world(t);
  w.triage();
  w.s.db.prepare("UPDATE machines SET state='ready', last_seen_at=? WHERE id=?").run(w.c.now, w.machine);
  const a = await w.ask();
  assert.deepEqual(a.groups, []);
  assert.doesNotMatch(a.lead.plain, /Laptop/);
  assert.doesNotMatch(a.lead.tech, /Laptop/);
});

test('a task to be shaped that the owner keeps is not listed under the away computer', async (t) => {
  const w = await world(t);
  const kept = w.triage();
  w.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(kept);
  assert.deepEqual(listed(await w.ask()), []);
  const id = w.triage();
  assert.deepEqual(listed(await w.ask()), [id]);
});

test('asking about one project does not count such a task of another', async (t) => {
  const w = await world(t);
  const other = joinMachine(w.s.db, 'Desktop').machine_id;
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(other, T0);
  w.s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  w.sleep(other);
  const mine = w.triage();
  const theirs = w.triage('p2');
  assert.deepEqual(listed(await w.ask()), [mine, theirs]);
  const a = await w.ask('&project=p1');
  assert.deepEqual(listed(a), [mine]);
  assert.deepEqual(both(a.lead), both(waitingLead(1)));
});
