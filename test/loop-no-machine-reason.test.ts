// A finished project with no machine chosen says so instead of "ready to start", on every screen that shows its loop, and
// a loop that was never started is not called paused. The reason is worked out when read: what is stored never changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { seedPresets } from '../server/presets-seed.ts';
import { createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { T0, addTask, all, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { words } from '../shared/words.ts';
import type { LoopEntry, ProjectLoopEntry } from '../shared/loops.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ProjectLoops } = await import('../web/src/screens/loop/ProjectLoops.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');

const NO_MACHINE = words('loop_no_machine');
const WHY = { tech: NO_MACHINE.tech, plain: NO_MACHINE.plain };
const ALL_PAUSED = 'All loops are paused. New ideas are still turned into tasks, which uses a little.';

/** A signed-in server with a joined machine, and projects made through its routes: each has Build and Look after. */
async function world(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  const project = async (name: string, finished = true): Promise<string> => {
    const made = await s.call('POST', '/api/projects', { name, repo_url: `https://github.com/example/${name}.git`, machine_id: machine });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    if (finished) assert.equal((await s.call('POST', `/api/projects/${made.json.id}/finish`)).status, 200);
    s.db.prepare('UPDATE projects SET machine_id=NULL WHERE id=?').run(made.json.id);
    return made.json.id;
  };
  const choose = (id: string, chosen: string | null = machine) => s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(chosen, id);
  const card = async (id: string): Promise<LoopEntry> => (await s.call('GET', '/api/loops')).json.loops.find((l: LoopEntry) => l.project_id === id);
  const loops = async (id: string): Promise<ProjectLoopEntry[]> => (await s.call('GET', `/api/projects/${id}/loops`)).json.loops;
  const store = (id: string, job: string, state: string, code: Parameters<typeof words>[0]) => {
    const w = words(code);
    s.db.prepare('UPDATE loops SET state=?, state_reason_code=?, state_reason_tech=?, state_reason_plain=? WHERE project_id=? AND job=?')
      .run(state, w.code, w.tech, w.plain, id, job);
  };
  const stored = () => all(s.db, 'SELECT * FROM loops ORDER BY id');
  return { ...s, machine, project, choose, card, loops, store, stored };
}

const reasons = async (w: Awaited<ReturnType<typeof world>>, id: string) => ({
  card: (await w.card(id)).reason, build: (await w.loops(id)).find((l) => l.job === 'build')!.reason,
  care: (await w.loops(id)).find((l) => l.job === 'maintain')!.reason,
});

test('(1)(2) a finished project without a machine says so, and with one has its old reason again', async (t) => {
  const w = await world(t);
  const fresh = await w.project('Fresh');
  const paused = await w.project('Paused');
  w.store(paused, 'build', 'stopped', 'loop_stopped_owner');
  const before = w.stored();

  for (const id of [fresh, paused]) {
    const r = await reasons(w, id);
    for (const got of [r.card, r.build, r.care]) assert.deepEqual(got, NO_MACHINE);
    w.choose(id);
  }
  const a = await reasons(w, fresh);
  assert.deepEqual([a.card.code, a.build.code, a.care.code], ['loop_stopped_ready', 'loop_stopped_ready', 'loop_waits_release']);
  const b = await reasons(w, paused);
  assert.deepEqual([b.card.code, b.build.code, b.care.code], ['loop_stopped_owner', 'loop_stopped_owner', 'loop_waits_release']);
  assert.deepEqual(w.stored(), before, 'the stored reason never changed');
});

test('(3) an unfinished setup and a loop that finished on its date keep their reasons', async (t) => {
  const w = await world(t);
  const draft = await w.project('Draft', false);
  assert.equal((await w.card(draft)).reason.code, 'loop_setting_up');
  const done = await w.project('Done');
  w.store(done, 'build', 'stopped', 'loop_finished');
  assert.equal((await w.card(done)).reason.code, 'loop_finished');
  assert.equal((await w.loops(done)).find((l) => l.job === 'build')!.reason.code, 'loop_finished');
});

test('(4) a ready task says it on Now and in Ask, and so does the answer to a sent idea', async (t) => {
  const s = setup({ app: { now: () => T0 + 3_600_000 } });
  t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("UPDATE loops SET state='setting_up'").run();
  s.db.prepare("UPDATE projects SET machine_id=NULL, setup_state='ready'").run();
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  addTask(s.db, 'N-1', 1);

  const card = (await s.call('GET', '/api/now?since=0')).json.cards[0];
  assert.ok(card.status.plain.startsWith(`${WHY.plain} `), card.status.plain);
  assert.ok(card.status.tech.startsWith(`${WHY.tech} · `), card.status.tech);
  const ask = (await s.call('GET', '/api/ask?q=waiting&since=0')).json;
  assert.deepEqual(ask.groups.map((g: any) => g.text), [WHY]);

  const idea = await s.call('POST', '/api/ideas', { text: 'Export', project: 'N' });
  assert.equal(idea.status, 201, JSON.stringify(idea.json));
  assert.ok(idea.json.note.plain.endsWith(` ${WHY.plain}`), idea.json.note.plain);
  assert.ok(idea.json.note.tech.endsWith(`. ${WHY.tech}`), idea.json.note.tech);
});

test('(5) the top bar says no machine chosen, and the Loops page counts such a loop as waiting for a machine', async (t) => {
  const w = await world(t);
  await w.project('Fresh');
  const list = (await w.call('GET', '/api/loops')).json;
  const more = { loops: await w.loops(list.loops[0].project_id) };

  const bar = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  bar.net.on('GET /api/loops', () => list);
  await act(async () => markStale());
  await bar.settle();
  const header = find(bar.box, (n) => n.nodeName === 'HEADER')!;
  const pill = (header.all() as Node_[]).find((n) => n.nodeName === 'A' && (n.attributes.href ?? '').startsWith('/loop/'))!;
  assert.equal(pill.textContent.trim(), 'Fresh · no machine chosen');
  const dot = find(pill, (n) => n.attributes['aria-hidden'] === 'true')!;
  const classes = (dot.attributes.class ?? dot.attributes.className).split(' ');
  assert.ok(classes.includes('bg-transparent') && !classes.includes('bg-ok'), 'hollow');

  const router = createMemoryRouter([{ path: '*', element: createElement(LoopsScreen) }], { initialEntries: ['/loops'] });
  const page = await mount(t, () => createElement(RouterProvider, { router }));
  page.net.on('GET /api/loops', () => list);
  page.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  page.net.on(`GET /api/projects/${list.loops[0].project_id}/loops`, () => more);
  await act(async () => markStale());
  await page.settle();
  assert.ok(page.view().includes('3 more loops: 3 waiting for a machine'), page.view());
  assert.equal(page.view().includes('paused'), false);
});

test('(6) the project page: ready to start or not started, never paused for a loop never started', async (t) => {
  const w = await world(t);
  const id = await w.project('Fresh');
  let answer = { loops: await w.loops(id) };
  const m = await mount(t, () => createElement(Fragment, null, createElement(ProjectLoops, { project: id, ready: true }), createElement(ToastHost)));
  m.net.on(`GET /api/projects/${id}/loops`, () => answer);
  const read = async () => { answer = { loops: await w.loops(id) }; await act(async () => markStale()); await m.settle(); };
  const row = (name: string) => find(m.box, (n) => n.nodeName === 'LI' && (n.all() as Node_[]).some((x) => x.nodeName === 'H3' && x.textContent === name))!;
  const chip = (name: string) => (find(row(name), (n) => n.nodeName === 'H3')!.parentNode!.childNodes[1] as Node_).textContent;
  const button = (label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label));

  await read();
  assert.equal(chip('Build'), 'Not started');
  assert.equal(button('Start: Build'), undefined);
  assert.ok(row('Build').textContent.includes(WHY.plain));
  assert.equal(m.view().includes(ALL_PAUSED), false);

  w.choose(id);
  await read();
  assert.equal(chip('Build'), 'Ready to start');
  assert.ok(button('Start: Build'));
  assert.equal(m.view().includes(ALL_PAUSED), false, 'nobody paused a loop that never ran');

  // As after Start and then Pause: every loop of the project is stopped.
  w.db.prepare("UPDATE loops SET state='stopped' WHERE project_id=?").run(id);
  w.store(id, 'build', 'stopped', 'loop_stopped_owner');
  await read();
  assert.equal(chip('Build'), 'Paused');
  assert.ok(button('Start: Build'));
  assert.ok(m.view().includes(ALL_PAUSED));

  w.choose(id, null);
  await read();
  assert.equal(chip('Build'), 'Paused');
  assert.equal(button('Start: Build'), undefined);
  assert.equal(m.view().includes(ALL_PAUSED), false, 'without a machine no idea is turned into a task');

  // An added loop cannot be started either, so the note after adding it does not ask for Start.
  m.net.on(`POST /api/projects/${id}/loops`, () => new Response('{}', { status: 200, headers: { 'x-change-id': 'c1' } }));
  await press(button('Add a loop')!);
  for (const label of ['Next', 'Next']) await press(button(label)!);
  const add = button('Add')!;
  await act(async () => { props(add).onClick({ preventDefault() {} }); });
  await m.settle();
  assert.match(m.view(), /It is paused\. Choose a machine, then start it\./);
});

test('(6) a paused maintenance loop keeps the line about ideas, although Build was never started', async (t) => {
  const w = await world(t);
  const id = await w.project('Cared');
  w.choose(id);
  let answer = { loops: await w.loops(id) };
  const m = await mount(t, () => createElement(ProjectLoops, { project: id, ready: true }));
  m.net.on(`GET /api/projects/${id}/loops`, () => answer);
  const read = async () => { answer = { loops: await w.loops(id) }; await act(async () => markStale()); await m.settle(); };

  await read();
  assert.equal(m.view().includes(ALL_PAUSED), false, 'no loop was ever started');

  // As after Start and then Pause of 'Look after' alone.
  w.store(id, 'maintain', 'stopped', 'loop_stopped_owner');
  await read();
  assert.ok(m.view().includes(ALL_PAUSED));
});
