// A running loop whose project has no machine chosen says so on Loops, in the top bar, on the cards of its tasks, in Ask
// and in Now's idle line, since no computer will ever take its work. The reason is worked out when read: what is stored
// never changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createMemoryRouter } from 'react-router-dom';
import { seedPresets } from '../server/presets-seed.ts';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { T0, addTask, all, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { words } from '../shared/words.ts';
import type { LoopEntry, ProjectLoopEntry } from '../shared/loops.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');

const code = words('loop_running_no_machine');
const WHY = { tech: code.tech, plain: code.plain };

async function server(t: TestContext) {
  const s = setup({ app: { now: () => T0 + 3_600_000 } });
  t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=4, last_seen_at=?").run(T0 + 3_600_000);
  return { ...s, machine };
}

/** A project with a running Build loop and no tasks, on the joined machine. */
async function seeded(t: TestContext) {
  const s = await server(t);
  seedProject(s.db, s.machine);
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  const unchoose = async () => {
    const done = await s.call('PATCH', '/api/projects/p1', { machine_id: null });
    assert.equal(done.status, 200, JSON.stringify(done.json));
  };
  const now = async () => (await s.call('GET', '/api/now?since=0')).json;
  const ask = async () => (await s.call('GET', '/api/ask?q=waiting&since=0')).json;
  const detail = async (id: string) => (await s.call('GET', `/api/tasks/${id}`)).json;
  const phase = (task: string, name: string, cause: string) =>
    s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, started_at, cause_code, cause_plain) VALUES (?,?,'p1',?,?,?,?)")
    .run(`h-${task}`, task, name, T0, cause, words(cause).plain);
  return { ...s, unchoose, now, ask, detail, phase };
}

const says = (status: { tech: string; plain: string }) => {
  assert.ok(status.plain.startsWith(WHY.plain), status.plain);
  assert.ok(status.tech.startsWith(WHY.tech), status.tech);
};

test('(1)(2) running loops without a machine say so, with no gradual start, and have their old reason with one', async (t) => {
  const s = await server(t);
  seedPresets(s.db);
  const made = await s.call('POST', '/api/projects', { name: 'Fresh', repo_url: 'https://github.com/example/fresh.git', machine_id: s.machine });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const id: string = made.json.id;
  assert.equal((await s.call('POST', `/api/projects/${id}/finish`)).status, 200);
  assert.equal((await s.call('POST', `/api/loops/${id}/start`)).status, 200);
  const running = words('loop_running');
  s.db.prepare("UPDATE loops SET state='running', state_reason_code=?, state_reason_tech=?, state_reason_plain=? WHERE project_id=?")
    .run(running.code, running.tech, running.plain, id);
  s.db.prepare("UPDATE loops SET engineers_max=4, goal='steady', started_at=? WHERE project_id=? AND job='build'").run(T0 + 3_600_000, id);
  const stored = () => all(s.db, 'SELECT * FROM loops ORDER BY id');
  const before = stored();
  const card = async (): Promise<LoopEntry> => (await s.call('GET', '/api/loops')).json.loops[0];
  const loops = async (): Promise<ProjectLoopEntry[]> => (await s.call('GET', `/api/projects/${id}/loops`)).json.loops;
  const of = (list: ProjectLoopEntry[], job: string) => list.filter((l) => l.job === job).map((l) => l.reason);
  assert.ok((await card()).ramp, 'the loop starts gradually while it has a machine');

  assert.equal((await s.call('PATCH', `/api/projects/${id}`, { machine_id: null })).status, 200);
  const c = await card();
  assert.deepEqual(c.reason, code);
  assert.equal(c.ramp, undefined);
  const list = await loops();
  assert.deepEqual(of(list, 'build'), [code]);
  assert.deepEqual(of(list, 'maintain'), [code]);
  const checks = of(list, 'check');
  assert.ok(checks.length > 0, 'the team has a checking loop');
  for (const r of checks) assert.equal(r.code, 'loop_check_no_machine');

  assert.equal((await s.call('PATCH', `/api/projects/${id}`, { machine_id: s.machine })).status, 200);
  assert.equal((await card()).reason.code, 'loop_running');
  const after = await loops();
  for (const job of ['build', 'maintain']) assert.deepEqual(of(after, job).map((r) => r.code), ['loop_running']);
  assert.deepEqual(stored(), before, 'the stored reason never changed');
});

test('(3) a ready task says it on its card, its detail, Ask and the idle line, and is not waiting for an engineer', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-1', 1);
  s.phase('N-1', 'waiting_slot', 'waiting_start');
  assert.equal((await s.now()).figures.slot.count, 1);
  await s.unchoose();
  const answer = await s.now();
  says(answer.cards[0].status);
  says((await s.detail('N-1')).status);
  assert.deepEqual((await s.ask()).groups.map((g: any) => g.text), [WHY]);
  assert.equal(answer.figures.slot.count, 0);
  assert.deepEqual(answer.figures.idle, WHY);
});

for (const [what, stage] of [['waits to be shaped', 'triage'], ['is held and waits to be split', 'held']] as const) {
  test(`(3) a task that ${what} says it on its detail, in Ask and in the idle line`, async (t) => {
    const s = await seeded(t);
    addTask(s.db, 'N-1', 1, { stage });
    if (stage === 'held') s.phase('N-1', 'held', 'split_waiting');
    await s.unchoose();
    says((await s.detail('N-1')).status);
    const ask = await s.ask();
    assert.deepEqual(ask.groups.map((g: any) => [g.text, g.count]), [[WHY, 1]]);
    assert.deepEqual((await s.now()).figures.idle, WHY);
  });
}

test('(3) ready and held tasks of one project share one group in Ask', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-1', 1);
  addTask(s.db, 'N-2', 2, { stage: 'held' });
  s.phase('N-2', 'held', 'split_waiting');
  await s.unchoose();
  assert.deepEqual((await s.ask()).groups.map((g: any) => [g.text, g.count]), [[WHY, 2]]);
});

test('(4) a ready task of a project with a machine is what the idle line speaks about', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-1', 1);
  await s.unchoose();
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, setup_state, created_at) VALUES ('p2','K','Kaiju',?,'development','ready',?)").run(s.machine, T0);
  s.db.prepare("INSERT INTO loops (project_id, state, engineers_max) VALUES ('p2','running',1)").run();
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES ('K-1','p2',1,'Task K-1','ready',?,?,?,?)")
    .run(T0 + 1, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]), T0, T0);
  const waits = words('waiting_start');
  assert.deepEqual((await s.now()).figures.idle, { tech: waits.tech, plain: waits.plain });
});

test('(5) a task the owner keeps, and one whose shaping stopped, keep their own words', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-1', 1);
  addTask(s.db, 'N-2', 2, { stage: 'triage' });
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-1'").run();
  s.phase('N-2', 'waiting_start', 'triage_stopped');
  await s.unchoose();
  assert.deepEqual((await s.detail('N-1')).status.plain, words('assign_owner').plain);
  assert.equal((await s.detail('N-2')).status.plain, words('triage_stopped').plain);
  const texts = (await s.ask()).groups.map((g: any) => g.text.plain);
  assert.equal(texts.length, 2);
  assert.ok(!texts.includes(WHY.plain), texts.join(' | '));
});

test('(6) the top bar says no machine chosen with a hollow dot, and running with a filled one once one is chosen', async (t) => {
  const s = await seeded(t);
  await s.unchoose();
  let answer = (await s.call('GET', '/api/loops')).json;
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/loops', () => answer);
  const read = async () => { await act(async () => markStale()); await m.settle(); };
  const pill = () => (find(m.box, (n) => n.nodeName === 'HEADER')!.all() as Node_[]).find((n) => n.nodeName === 'A' && (n.attributes.href ?? '').startsWith('/loop/'))!;
  const classes = () => {
    const dot = find(pill(), (n) => n.attributes['aria-hidden'] === 'true')!;
    return (dot.attributes.class ?? dot.attributes.className).split(' ');
  };

  await read();
  assert.equal(pill().textContent.trim(), 'Notch · no machine chosen');
  assert.ok(classes().includes('bg-transparent') && !classes().includes('bg-ok'), 'hollow');

  assert.equal((await s.call('PATCH', '/api/projects/p1', { machine_id: s.machine })).status, 200);
  answer = (await s.call('GET', '/api/loops')).json;
  await read();
  assert.equal(pill().textContent.trim(), 'Notch · running');
  assert.ok(classes().includes('bg-ok'), 'filled');
});
