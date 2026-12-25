// Undo of a new project is refused while it holds something of the owner's, and the sentence says what that is.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const TODAY = 'This project already has goals, ideas or tasks, so it was kept. Nothing was changed.';
const TODAY_TECH = 'project refused: it holds goals, ideas, tasks, people or sensitive areas, or its rows cannot be removed';
/** For each kind: the table its technical wording names, and its plain sentence. */
const KINDS = {
  plan: ['plan_items', 'This project already has a plan, so it was kept. Nothing was changed.'],
  areas: ['sensitive_areas', 'The sensitive areas of this project were changed, so it was kept. Nothing was undone.'],
  rules: ['assign_rules', 'The rules for who gets what were changed in this project, so it was kept. Nothing was undone.'],
  lessons: ['lessons', 'A lesson was saved for this project, so it was kept. Nothing was changed.'],
  people: ['people', 'The people of this project were changed, so it was kept. Nothing was undone.'],
  setup: ['jobs', 'A computer is still working on the setup of this project, so it was kept. Nothing was changed. Try again when it is done.'],
} as const;
type Kind = keyof typeof KINDS;

async function world(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machine);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine);

  const ok = async (reply: Promise<Reply>) => {
    const r = await reply;
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    return r;
  };
  const added = await ok(s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git', machine_id: machine }));
  const id = added.json.id as string;
  const start = added.headers.get('x-change-id')!;
  const post = (path: string, body: unknown) => ok(s.call('POST', `/api/projects/${id}/${path}`, body));
  const undo = () => s.call('POST', `/api/undo/${start}`);
  /** Finishes the setup and takes that back, which leaves the usual team, areas and rules. */
  const setUp = async () => {
    const finished = await post('finish', undefined);
    await ok(s.call('POST', `/api/undo/${finished.headers.get('x-change-id')}`));
  };
  const stored = () => ['projects', 'loops', 'people', 'sensitive_areas', 'assign_rules', 'lessons', 'plan_items', 'tasks', 'goals', 'ideas', 'jobs', 'changes']
    .map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`));
  const refused = async (code: string, tech: string, plain: string) => {
    const before = stored();
    const r = await undo();
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.deepEqual([r.json.code, r.json.tech, r.json.error], [code, tech, plain]);
    assert.deepEqual(stored(), before, 'a refusal changes nothing');
    assert.ok(one(s.db, 'SELECT id FROM projects WHERE id=?', id));
  };
  const keptAs = (kind: Kind) => {
    const w = words('project_has_work', { kept: kind });
    assert.ok(w.tech.includes(`kept=${kind}`) && w.tech.includes(KINDS[kind][0]), w.tech);
    return refused('project_has_work', w.tech, KINDS[kind][1]);
  };
  const gone = async () => {
    await ok(undo());
    assert.deepEqual(all(s.db, 'SELECT id FROM projects'), []);
  };

  /** Each thing that keeps a project, made through its route where there is one. */
  const plan = () => post('plan-items', { kind: 'promise', text: 'Works offline' });
  const area = () => post('areas', { name: 'Payments', globs: ['server/pay/**'] });
  const rule = async () => {
    await setUp();
    const person = one<{ id: string }>(s.db, 'SELECT id FROM people WHERE project_id=? ORDER BY sort', id).id;
    await post('rules', { match: {}, personId: person, tier: 'strong', labelTech: 'all tasks', labelPlain: 'Everything' });
  };
  // A lesson is only ever saved by the engine.
  const lesson = () => s.db.prepare("INSERT INTO lessons (id, project_id, text, source) VALUES ('l1',?,'Run the tests first','feedback')").run(id);
  const person = () => post('people', { template: 'engineer', name: 'Extra', job_line: 'Builds tasks' });
  /** A reading of the code, taken by the computer and still running. */
  const reading = async () => {
    await post('read', undefined);
    return claimWork(s.app.engine, machine, { free_engineer_slots: 1, free_test_slots: 1 })!;
  };
  const finishReading = (job: { id: string }) => finishWork(s.app.engine, machine, job.id, { result: { outcome: 'ok', answer: {
    tools: 'TypeScript.', how_to_test: 'With the test script.', release: 'By hand.', activity: 'Worked on this week.',
    checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: [],
  } } });

  return { s, id, ok, refused, keptAs, gone, setUp, plan, area, rule, lesson, person, reading, finishReading };
}
type World = Awaited<ReturnType<typeof world>>;

const MAKE: Record<Kind, (w: World) => unknown> = {
  plan: (w) => w.plan(), areas: (w) => w.area(), rules: (w) => w.rule(), lessons: (w) => w.lesson(), people: (w) => w.person(), setup: (w) => w.reading(),
};

for (const kind of Object.keys(KINDS) as Kind[]) {
  test(`the Undo says what kept the project: ${kind}`, async (t) => {
    const w = await world(t);
    await MAKE[kind](w);
    await w.keptAs(kind);
  });
}

test('a task, a goal and an idea give the usual sentence, also with a changed area and a plan', async (t) => {
  const rows: Record<string, (w: World) => unknown> = {
    task: (w) => w.s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, created_at, updated_at) VALUES ('t1',?,1,'Fix','triage',1,1,1)").run(w.id),
    goal: (w) => w.ok(w.s.call('POST', '/api/goals', { project: w.id, title: 'Be quick' })),
    idea: (w) => w.s.db.prepare("INSERT INTO ideas (id, project_id, text, state, created_at) VALUES ('i1',?,'Dark mode','new',1)").run(w.id),
  };
  for (const [name, make] of Object.entries(rows)) {
    await t.test(name, async (t2) => {
      const w = await world(t2);
      await w.area();
      await w.plan();
      await make(w);
      await w.refused('project_has_work', TODAY_TECH, TODAY);
    });
  }
});

test('a project with an untouched team, areas and rules is removed by Undo', async (t) => {
  const w = await world(t);
  await w.setUp();
  for (const table of ['people', 'sensitive_areas', 'assign_rules']) assert.ok(all(w.s.db, `SELECT id FROM ${table}`).length, table);
  await w.gone();
});

test('a loop the owner added is still named', async (t) => {
  const w = await world(t);
  await w.ok(w.s.call('POST', `/api/projects/${w.id}/loops`, { name: 'Errands', job: 'maintain' }));
  await w.refused('project_has_loop', 'project refused: it has a loop the owner added or changed',
    'You added or changed the loop "Errands" in this project, so it was kept. Nothing was changed.');
});

test('once the running setup step has ended, the same Undo works', async (t) => {
  const w = await world(t);
  const job = await w.reading();
  await w.keptAs('setup');
  w.finishReading(job);
  await w.gone();
});

test('an unknown kind, and none, give the usual two wordings', () => {
  for (const params of [{}, { kept: undefined }, { kept: 'tasks' }, { kept: 'toString' }]) {
    const w = words('project_has_work', params);
    assert.deepEqual([w.tech, w.plain], [TODAY_TECH, TODAY], JSON.stringify(params));
  }
});
