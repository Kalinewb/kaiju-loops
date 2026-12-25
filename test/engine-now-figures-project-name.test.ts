// With several projects and none chosen, Now's figures 'Waiting for the tests' and 'Waiting for a slot' name the project
// whose reason they show.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import type { Cause } from '../shared/flow.ts';
import { nowFigures } from '../shared/now-status.ts';
import type { NowAnswer } from '../shared/now.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const NOTCH = { tech: 'N', plain: 'Notch' };
const MILL = { tech: 'M', plain: 'Mill' };
const PROJECTS = [['p1', NOTCH], ['p2', MILL]] as const;

const FIGURES = [
  { key: 'tests', label: 'Waiting for the tests', stage: 'tests', code: 'waiting_tests', two: { ahead: 1, minutes: 6 }, three: { ahead: 2, minutes: 12 } },
  { key: 'slot', label: 'Waiting for a slot', stage: 'ready', code: 'waiting_slot', two: { busy: 2, max: 2 }, three: { busy: 3, max: 3 } },
] as const;
type Figure = (typeof FIGURES)[number];

/** Two running projects, each on a computer of its own unless there is only Notch, and no task. */
async function world(t: TestContext, { mill = true } = {}) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const notchMachine = joinMachine(s.db).machine_id;
  seedProject(s.db, notchMachine);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  await s.login();
  if (mill) {
    const millMachine = joinMachine(s.db, 'Desktop').machine_id;
    s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(millMachine, T0);
    s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  }
  let seq = 0;
  /** A task in the figure's wait; `since` orders them, and `params` makes the words differ. */
  const waits = (f: Figure, project: string, params: Cause['params'] = {}, since = T0) => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`] });
    s.db.prepare('UPDATE tasks SET project_id=?, stage=? WHERE id=?').run(project, f.stage, id);
    setPhase(s.db, { id, project_id: project }, { phase: f.code, cause: { code: f.code, params } }, since);
    return id;
  };
  const figures = async (project?: string) => {
    const r = await s.call('GET', `/api/now?since=0${project ? `&project=${project}` : ''}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).figures;
  };
  return { s, notchMachine, waits, figures };
}

const drawn = (all: NowAnswer['figures'], f: Figure) => nowFigures(all).find((d) => d.label === f.label)!.cause;

/** The figure names the project, and both drawn wordings are the name, then what that project alone says. */
async function names(w: Awaited<ReturnType<typeof world>>, f: Figure, project: string, name: { tech: string; plain: string }) {
  const all = (await w.figures())[f.key], alone = (await w.figures(project))[f.key];
  assert.deepEqual(all.project, name);
  assert.deepEqual(all.cause, alone.cause);
  assert.ok(!('project' in alone));
  assert.deepEqual(drawn(await w.figures(), f), { tech: `${name.tech}: ${all.cause.tech}`, plain: `${name.plain}: ${all.cause.plain}` });
}

async function unnamed(w: Awaited<ReturnType<typeof world>>, f: Figure, count: number, project?: string) {
  const figures = await w.figures(project);
  assert.equal(figures[f.key].count, count);
  assert.ok(!('project' in figures[f.key]));
  assert.deepEqual(drawn(figures, f), count ? figures[f.key].cause : undefined);
}

for (const f of FIGURES) {
  test(`${f.label}: the project is named, whichever of the two it is`, async (t) => {
    for (const [project, name] of PROJECTS) {
      const w = await world(t);
      w.waits(f, project);
      await names(w, f, project, name);
    }
  });

  test(`${f.label}: with different words, the project of the reason shown is named`, async (t) => {
    for (const [first, name] of PROJECTS) {
      const w = await world(t);
      const other = first === 'p1' ? 'p2' : 'p1';
      w.waits(f, other, f.three, T0 + 1000);
      w.waits(f, first, f.two, T0);
      const all = (await w.figures())[f.key];
      assert.equal(all.count, 2);
      assert.notEqual(all.cause.plain, (await w.figures(other))[f.key].cause.plain);
      await names(w, f, first, name);
    }
  });

  test(`${f.label}: the same words in both projects name neither`, async (t) => {
    const w = await world(t);
    w.waits(f, 'p1');
    w.waits(f, 'p2');
    await unnamed(w, f, 2);
  });

  test(`${f.label}: no name with a project chosen, with one project or with nothing waiting`, async (t) => {
    const two = await world(t);
    await unnamed(two, f, 0);
    two.waits(f, 'p2');
    await unnamed(two, f, 1, 'p2');
    await unnamed(two, f, 0, 'p1');
    const one = await world(t, { mill: false });
    one.waits(f, 'p1');
    await unnamed(one, f, 1);
  });

  test(`${f.label}: reading writes nothing`, async (t) => {
    const w = await world(t);
    w.waits(f, 'p2');
    const changes = () => (w.s.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    await w.figures(); // the session is marked as seen on its first request
    const before = changes();
    assert.deepEqual((await w.figures())[f.key].project, MILL);
    assert.equal(changes(), before);
  });
}

// Only started work can give the away reason here: a ready task of a computer that is away does not wait for a slot.
test('a computer that is away and serves both projects gives no name', async (t) => {
  const [tests] = FIGURES;
  const w = await world(t);
  w.waits(tests, 'p1', tests.two);
  w.waits(tests, 'p2', tests.three);
  w.s.db.prepare("UPDATE projects SET machine_id=?").run(w.notchMachine);
  w.s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(T0, w.notchMachine);
  assert.match((await w.figures())[tests.key].cause.plain, /"Laptop"|stopped answering/);
  await unnamed(w, tests, 2);
});

test('a computer that is away leaves nothing waiting for a slot, so there is no name', async (t) => {
  const [, slot] = FIGURES;
  const w = await world(t);
  w.waits(slot, 'p1');
  w.waits(slot, 'p2');
  w.s.db.prepare("UPDATE projects SET machine_id=?").run(w.notchMachine);
  w.s.db.prepare("UPDATE machines SET state='asleep', last_seen_at=? WHERE id=?").run(T0, w.notchMachine);
  await unnamed(w, slot, 0);
});
