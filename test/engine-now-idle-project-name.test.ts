// With several projects and none chosen, Now's idle line and Ask's first line name the project whose reason they give.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import type { AskAnswer } from '../shared/ask.ts';
import type { Cause } from '../shared/flow.ts';
import { nowFigures } from '../shared/now-status.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const NOTCH = { tech: 'N', plain: 'Notch' };
const MILL = { tech: 'M', plain: 'Mill' };

/** Two projects, each with a running loop on a computer of its own, and no task. */
async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const notchMachine = joinMachine(s.db).machine_id;
  seedProject(s.db, notchMachine);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  await s.login();
  let seq = 0;
  const millMachine = joinMachine(s.db, 'Desktop').machine_id;
  const addMill = () => {
    s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(millMachine, T0);
    s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  };
  const task = (stage: string, project = 'p1') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`] });
    s.db.prepare('UPDATE tasks SET project_id=?, stage=? WHERE id=?').run(project, stage, id);
    return id;
  };
  const waits = (cause: Cause, stage: string, project: string) => {
    const id = task(stage, project);
    setPhase(s.db, { id, project_id: project }, { phase: cause.code === 'waiting_limit' ? cause.code : 'waiting_start', cause }, T0);
    return id;
  };
  const asleep = (machine: string) => s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(T0, machine);
  const loop = (state: string, project: string) => s.db.prepare('UPDATE loops SET state=? WHERE project_id=?').run(state, project);
  const checking = (project: string) => s.db.prepare("INSERT INTO loops (id, project_id, state, max_attempts, engineers_max, job) VALUES (?,?,'running',3,1,'check')").run(`check-${project}`, project);
  const get = async <T>(url: string): Promise<T> => {
    const r = await s.call('GET', url);
    assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.json)}`);
    return r.json as T;
  };
  const figures = async (project?: string) => (await get<NowAnswer>(`/api/now?since=0${project ? `&project=${project}` : ''}`)).figures;
  const lead = async (project?: string) => (await get<AskAnswer>(`/api/ask?q=waiting&since=0${project ? `&project=${project}` : ''}`)).lead;
  return { s, c, notchMachine, millMachine, addMill, task, waits, asleep, loop, checking, figures, lead };
}
type World = Awaited<ReturnType<typeof world>>;

/** The line names the project in both wordings, and without the name it is what that project alone says. */
async function names(w: World, project: string, name: { tech: string; plain: string }) {
  const all = await w.figures(), alone = await w.figures(project);
  assert.deepEqual(all.idle, alone.idle);
  assert.deepEqual(all.idleProject, name);
  assert.equal(alone.idleProject, undefined);
  assert.deepEqual(nowFigures(all)[0]!.cause, { tech: `${name.tech}: ${all.idle.tech}`, plain: `${name.plain}: ${all.idle.plain}` });
}

async function unnamed(w: World, code?: string) {
  const f = await w.figures();
  assert.equal(f.atWork, 0);
  if (code) assert.equal(f.idle.plain, words(code, { n: 1 }).plain);
  assert.equal(f.idleProject, undefined);
  assert.ok(!('idleProject' in f));
}

test('a ready task that waits names its project, whichever of the two it is', async (t) => {
  for (const [project, name] of [['p1', NOTCH], ['p2', MILL]] as const) {
    const w = await world(t);
    w.addMill();
    w.task('ready', project);
    assert.match((await w.figures()).idle.plain, /^Waiting for its turn/);
    await names(w, project, name);
  }
});

test('a computer that is away names the project that waits for it', async (t) => {
  const w = await world(t);
  w.addMill();
  w.task('ready', 'p2');
  w.asleep(w.millMachine);
  assert.match((await w.figures()).idle.plain, /"Desktop"/);
  await names(w, 'p2', MILL);
});

test('a held review names its project', async (t) => {
  const w = await world(t);
  w.addMill();
  w.waits({ code: 'waiting_limit', params: { window: 'week', until: '18:00' } }, 'review', 'p2');
  assert.match((await w.figures()).idle.plain, /18:00/);
  await names(w, 'p2', MILL);
});

test('a ready task that no running loop takes names its project', async (t) => {
  const w = await world(t);
  w.addMill();
  w.task('ready', 'p2');
  w.loop('stopped', 'p2');
  // The project alone has no loop running at all, so it says that instead: not compared as `names` does.
  const f = await w.figures();
  assert.equal(f.idle.plain, 'Stopped: ready to start.');
  assert.deepEqual(f.idleProject, MILL);
  assert.equal(nowFigures(f)[0]!.cause!.plain, 'Mill: Stopped: ready to start.');
  assert.equal(nowFigures(f)[0]!.cause!.tech, `M: ${f.idle.tech}`);
  // Also when the only loop that runs anywhere looks around.
  w.loop('stopped', 'p1');
  w.checking('p1');
  assert.deepEqual((await w.figures()).idleProject, MILL);
});

test('a loop that is stopping names its project, and two that are stopping name neither', async (t) => {
  const w = await world(t);
  w.addMill();
  w.loop('stopped', 'p1');
  w.loop('stopping', 'p2');
  await names(w, 'p2', MILL);
  w.loop('stopping', 'p1');
  await unnamed(w, 'loop_stopping');
});

test('started work held by the AI plan in one stopping project names it', async (t) => {
  const w = await world(t);
  w.addMill();
  w.waits({ code: 'waiting_limit', params: { window: 'week', until: '18:00' } }, 'review', 'p2');
  w.loop('stopping', 'p1');
  w.loop('stopping', 'p2');
  assert.match((await w.figures()).idle.tech, /^stopping · started tasks held/);
  assert.deepEqual((await w.figures()).idleProject, MILL);
});

test('the same words from two projects speak for both, so neither is named', async (t) => {
  const w = await world(t);
  w.addMill();
  w.task('ready', 'p1');
  w.task('ready', 'p2');
  await unnamed(w);
  // One computer for both, and it is away.
  w.s.db.prepare("UPDATE projects SET machine_id=? WHERE id='p2'").run(w.notchMachine);
  w.asleep(w.notchMachine);
  await unnamed(w);
});

test('with one project the line reads as before', async (t) => {
  const w = await world(t);
  w.task('ready');
  const f = await w.figures();
  assert.match(f.idle.plain, /^Waiting for its turn/);
  assert.ok(!('idleProject' in f));
  assert.deepEqual(nowFigures(f)[0]!.cause, f.idle);
});

test('a general reason has no project', async (t) => {
  const cases: [string, (w: World) => void][] = [
    ['idle_nothing_ready', () => {}],
    ['idle_no_loop', (w) => { w.task('ready', 'p2'); w.loop('stopped', 'p1'); w.loop('stopped', 'p2'); }],
    ['idle_only_checks', (w) => { w.loop('stopped', 'p1'); w.loop('stopped', 'p2'); w.checking('p2'); }],
    ['idle_needs_you', (w) => {
      const id = w.task('held', 'p2');
      w.s.db.prepare("INSERT INTO questions (id, kind, task_id, project_id, choices, state, created_at) VALUES ('q1','question',?,'p2',?,'open',?)")
        .run(id, JSON.stringify([{ label: 'Try again', action: 'retry', primary: true }]), T0);
    }],
    ['idle_shaping', (w) => {
      const id = w.task('triage', 'p2');
      w.s.db.prepare("INSERT INTO jobs (id, kind, task_id, project_id, machine_id, state, payload, created_at) VALUES ('j1','role',?,'p2',?,'leased',?,?)")
        .run(id, w.millMachine, JSON.stringify({ role_name: 'pm' }), T0);
    }],
  ];
  for (const [code, arrange] of cases) {
    const w = await world(t);
    w.addMill();
    arrange(w);
    await unnamed(w, code);
  }
});

test('the sample reason names its project once', async (t) => {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  addSampleProjects(s.db, c.now);
  s.db.prepare("DELETE FROM tasks WHERE stage IN ('ready','building','tests','review','merging')").run();
  s.db.prepare(`INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at)
    VALUES ('NS-91','sample-northwind-shop',91,'Sample','','ready',?,'critical','feature',?,'[]',?,?)`).run(c.now, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]), c.now, c.now);
  const f = ((await s.call('GET', '/api/now?since=0')).json as NowAnswer).figures;
  assert.equal(f.idle.plain.split('Northwind Shop').length, 2, f.idle.plain);
  assert.equal(f.idleProject, undefined);
});

test('Ask ends its first line as Now says it', async (t) => {
  const w = await world(t);
  w.addMill();
  w.loop('stopped', 'p1');
  w.loop('stopping', 'p2');
  const none = 'Nothing is waiting.';
  const { idle } = await w.figures();
  const lead = await w.lead();
  assert.ok(lead.plain.startsWith(none.slice(0, 7)), lead.plain);
  assert.ok(lead.plain.endsWith(` Mill: ${idle.plain}`), lead.plain);
  assert.ok(lead.tech.endsWith(` · M: ${idle.tech}`), lead.tech);
  const one = await w.lead('p2');
  assert.ok(one.plain.endsWith(` ${idle.plain}`) && !one.plain.includes('Mill'), one.plain);
  assert.ok(!one.tech.includes('M: '), one.tech);
});
