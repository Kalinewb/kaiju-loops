// Now and Ask in a project with several loops: who is at work and how many may be, and why nobody is, look at the loop that
// takes each task (shared/loop-work.ts), not only at the Build loop. The second loop has a lower `sort` than the Build loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import type { WordCode, WordParams } from '../shared/words.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;

const wording = (code: WordCode, params: WordParams = {}) => { const w = words(code, params); return { tech: w.tech, plain: w.plain }; };

/** Project p1 with a Build loop of 2 engineers, set up, on a computer with 8 places. It has no task yet. */
async function world(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=8, last_seen_at=?').run(NOW);
  seedProject(s.db, m.machine_id, { engineersMax: 2 });
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  /** A second loop of p1, before the Build loop in the order. */
  const second = (job: 'maintain' | 'check', state: string, engineers = 3) =>
    s.db.prepare("INSERT INTO loops (id, project_id, job, name, sort, state, max_attempts, engineers_max) VALUES ('l2','p1',?,'Second',-1,?,3,?)").run(job, state, engineers);
  const build = (state: string) => {
    const w = words(state === 'stopped' ? 'loop_stopped_owner' : state === 'stopping' ? 'loop_stopping' : 'loop_running');
    s.db.prepare("UPDATE loops SET state=?, state_reason_code=?, state_reason_tech=?, state_reason_plain=? WHERE id='p1'").run(state, w.code, w.tech, w.plain);
  };
  /** A task of p1 in a started stage, built by `loop`. */
  const started = (id: string, seq: number, stage: string, kind: string, loop: string) => {
    addTask(s.db, id, seq, { stage, kind });
    s.db.prepare('INSERT INTO attempts (id, task_id, n, machine_id, started_at, loop_id) VALUES (?,?,1,?,?,?)').run(`${id}-a1`, id, m.machine_id, T0, loop);
  };
  const now = async (project = 'p1'): Promise<NowAnswer> => {
    const r = await s.call('GET', `/api/now?since=${DAY}&project=${project}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const figures = async (project = 'p1') => (await now(project)).figures;
  const ask = async (project = 'p1') => (await s.call('GET', `/api/ask?q=waiting&since=${DAY}&project=${project}`)).json as
    { lead: { tech: string; plain: string }; groups: { text: { plain: string } }[] };
  return { ...s, m, second, build, started, now, figures, ask };
}

/** The idle line is this wording, the card of `id` starts with it, and so does the group Ask puts it in. */
async function waitsLike(w: Awaited<ReturnType<typeof world>>, id: string, expected: { tech: string; plain: string }) {
  const a = await w.now();
  assert.deepEqual(a.figures.idle, expected);
  const status = a.cards.find((c) => c.id === id)!.status;
  assert.ok(status.tech.startsWith(`${expected.tech} · `), status.tech);
  assert.ok(status.plain.startsWith(`${expected.plain} `), status.plain);
  assert.deepEqual((await w.ask()).groups.map((g) => g.text.plain), [expected.plain]);
}

test('with Build paused, a fix the maintenance loop builds is work, with that loop\'s engineers', async (t) => {
  const w = await world(t);
  w.build('stopped'); w.second('maintain', 'running');
  w.started('N-2', 2, 'building', 'fix', 'l2');
  const f = await w.figures();
  assert.equal(f.atWork, 1);
  assert.equal(f.engineers, 3);
  assert.deepEqual(f.idle, wording('loop_running', { engineers: 1 }));
  assert.deepEqual((await w.ask()).lead, { tech: 'nothing waiting', plain: 'Nothing is waiting.' });
});

test('with Build paused and nothing to fix, a ready feature says it waits for the Build loop', async (t) => {
  const w = await world(t);
  w.build('stopped'); w.second('maintain', 'running');
  addTask(w.db, 'N-2', 2);
  await waitsLike(w, 'N-2', wording('waiting_build_loop'));
});

test('the same beside a loop that only looks around: the card\'s reason, not that no loop is building', async (t) => {
  const w = await world(t);
  w.build('stopped'); w.second('check', 'running');
  addTask(w.db, 'N-2', 2);
  await waitsLike(w, 'N-2', wording('loop_stopped_owner'));
  assert.equal((await w.figures()).engineers, 0);
  // With no task left in question, the line about the loops that look around is back.
  w.db.prepare("UPDATE tasks SET stage='dropped'").run();
  assert.deepEqual((await w.figures()).idle, wording('idle_only_checks'));
});

test('with both loops running, their work and their engineers are added, never past the places of the computer', async (t) => {
  const w = await world(t);
  w.second('maintain', 'running');
  w.started('N-2', 2, 'building', 'feature', 'p1');
  w.started('N-3', 3, 'building', 'fix', 'l2');
  const f = await w.figures();
  assert.equal(f.atWork, 2);
  assert.equal(f.engineers, 5);
  w.db.prepare('UPDATE machines SET engineer_slots=4').run();
  assert.equal((await w.figures()).engineers, 4);
});

test('Build stopping with its last task in tests on an away computer, maintenance paused: the computer is why', async (t) => {
  const w = await world(t);
  w.build('stopping'); w.second('maintain', 'stopped');
  w.started('N-2', 2, 'tests', 'feature', 'p1');
  w.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES ('ph','N-2','p1','waiting_tests','waiting_tests','t','Waiting for tests.',?)").run(T0);
  w.db.prepare("UPDATE machines SET state='asleep'").run();
  const idle = (await w.figures()).idle;
  assert.match(idle.plain, /Laptop/);
  assert.equal(idle.plain, (await w.ask()).groups[0].text.plain);
});

test('with really nothing ready, the line says so', async (t) => {
  const w = await world(t);
  w.build('stopped'); w.second('maintain', 'running');
  assert.deepEqual((await w.figures()).idle, wording('idle_nothing_ready'));
});

test('a ready feature the owner keeps is not the reason', async (t) => {
  const w = await world(t);
  w.build('stopped'); w.second('maintain', 'running');
  addTask(w.db, 'N-2', 2);
  w.db.prepare('UPDATE tasks SET assignee_owner=1').run();
  assert.deepEqual((await w.figures()).idle, wording('idle_nothing_ready'));
  w.db.prepare("UPDATE loops SET job='check' WHERE id='l2'").run();
  assert.deepEqual((await w.figures()).idle, wording('idle_only_checks'));
});

test('a ready feature that waits for the paused Build loop does not wait for an engineer', async (t) => {
  const w = await world(t);
  w.build('stopped'); w.second('maintain', 'running');
  addTask(w.db, 'N-2', 2);
  w.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES ('ph','N-2','p1','waiting_slot','waiting_slot','t','Waiting for an engineer.',?)").run(T0);
  assert.equal((await w.figures()).slot.count, 0);
  w.build('running');
  assert.equal((await w.figures()).slot.count, 1);
});

test('beside a second project whose Build loop runs, each project and all projects are right', async (t) => {
  const w = await world(t);
  w.build('stopped');
  addTask(w.db, 'N-2', 2);
  w.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','O','Other',?,'development',?,'ready')").run(w.m.machine_id, T0);
  w.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,4)").run();
  // p1 has no running loop, p2 has nothing ready: all projects still must not say that nothing is ready.
  assert.deepEqual((await w.figures('p1')).idle, wording('idle_no_loop'));
  assert.deepEqual((await w.figures('p2')).idle, wording('idle_nothing_ready'));
  const all = await w.figures('all');
  assert.deepEqual(all.idle, wording('loop_stopped_owner'));
  assert.equal(all.engineers, 4);
  assert.deepEqual((await w.ask('all')).groups.map((g) => g.text.plain), [wording('loop_stopped_owner').plain]);
  // With p1's maintenance loop running, p1 and all projects name the paused Build loop.
  w.second('maintain', 'running');
  assert.deepEqual((await w.figures('p1')).idle, wording('waiting_build_loop'));
  assert.deepEqual((await w.figures('p2')).idle, wording('idle_nothing_ready'));
  assert.deepEqual((await w.figures('all')).idle, wording('waiting_build_loop'));
  assert.equal((await w.figures('all')).engineers, 7);
});
