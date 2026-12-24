// The line under "Who is in this loop": who is at work now, read through the people route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { finishWork } from '../server/engine/report.ts';
import { placePerson } from '../server/engine/team.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';
import { T0, addTask, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

type Text = { tech: string; plain: string };

async function world(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => T0 } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 6 });
  s.db.prepare('UPDATE machines SET engineer_slots=6').run();
  const load = async (): Promise<Text[]> => {
    const r = await s.call('GET', '/api/projects/p1/people');
    assert.equal(r.status, 200);
    return r.json.load;
  };
  const plain = async () => (await load()).map((l) => l.plain);
  const figures = async () => (await s.call('GET', '/api/now?since=0&project=p1')).json.figures as { atWork: number; engineers: number; idle: Text };
  const person = (id: string, name: string, template = 'custom') =>
    s.db.prepare("INSERT INTO people (id, project_id, template, name, job_line) VALUES (?,'p1',?,?,'Does things.')").run(id, template, name);
  const job = (role: string, personId: string | null, state = 'leased', projectId = 'p1') => {
    const id = createJob(s.db, { kind: 'role', projectId, machineId: m.machine_id, payload: { kind: 'role', role_name: role, person_id: personId } }, T0);
    s.db.prepare('UPDATE jobs SET state=? WHERE id=?').run(state, id);
    return id;
  };
  const build = () => s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-1'").run();
  return { s, m, load, plain, figures, person, job, build };
}

test('one task building: the engineers come first, with the numbers Now shows', async (t) => {
  const w = await world(t);
  w.build();
  const f = await w.figures();
  assert.deepEqual([f.atWork, f.engineers], [1, 6]);
  assert.deepEqual(await w.load(), [{ tech: 'engineers at work: 1 of 6', plain: 'Engineers at work: 1 of 6.' }]);
});

test('each leased role job says who is at work; one that is not leased says nothing', async (t) => {
  const w = await world(t);
  w.build();
  const roles = [
    ['goals', 'Gus', 'is planning tasks from your goals.'], ['split', 'Sol', 'is cutting a task into smaller parts.'],
    ['pm', 'Pia', 'is shaping a task.'], ['lead', 'Lee', 'is going through the queue.'], ['look', 'Ada', 'is looking around for something to report.'],
  ] as const;
  for (const [role, name] of roles) { w.person(role, name); for (const state of ['queued', 'done', 'failed', 'lost']) w.job(role, role, state); }
  assert.equal((await w.load()).length, 1, 'only the engineers');
  for (const [role] of roles) w.job(role, role);
  assert.deepEqual((await w.plain()).slice(1), [...roles].reverse().map(([, name, what]) => `${name} ${what}`));
  for (const l of await w.load()) assert.ok(l.tech.length > 0);
});

test('start, plain and foreign jobs, a damaged payload and a removed person do not break the answer', async (t) => {
  const w = await world(t);
  w.build();
  w.s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','K','Kaiju',1)").run();
  w.job('start', null); w.job('plain', null); w.job('look', null, 'leased', 'p2');
  for (const payload of ['null', '[1]', '"look"', '{"role_name":7}']) w.s.db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(payload, w.job('look', null));
  assert.equal((await w.load()).length, 1);
  w.job('look', 'gone'); w.job('lead', 'gone'); w.job('pm', null);
  w.s.db.prepare('UPDATE jobs SET payload=? WHERE id=?').run('{"role_name":"split","person_id":{}}', w.job('split', null));
  assert.deepEqual((await w.plain()).slice(1), [
    'Somebody is looking around for something to report.', 'The lead is going through the queue.',
    'The product manager is shaping a task.', 'The product manager is cutting a task into smaller parts.',
  ]);
});

test('changes that wait for the reviewer are counted, not those the owner keeps', async (t) => {
  const w = await world(t);
  for (const [i, keeps] of [0, 0, 1].entries()) {
    const id = `N-${10 + i}`;
    addTask(w.s.db, id, 10 + i, { stage: 'review' });
    w.s.db.prepare('UPDATE tasks SET assignee_owner=? WHERE id=?').run(keeps, id);
    w.s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES (?,?,'p1','waiting_review','waiting_review','t','Waiting.',?)")
      .run(`ph-${id}`, id, T0);
  }
  assert.ok((await w.plain()).includes('Changes waiting for the reviewer: 2.'));
});

for (const [name, sql] of [
  ['running', ''], ['stopped', "UPDATE loops SET state='stopped'"], ['away', "UPDATE machines SET state='asleep', last_seen_at=0"],
] as const) {
  test(`with nobody at work the reason is the one Now gives: ${name} loop`, async (t) => {
    const w = await world(t);
    if (sql) w.s.db.exec(sql);
    const idle = (await w.figures()).idle;
    assert.deepEqual((await w.load()).at(-1), idle);
    assert.ok(!(await w.plain()).some((p) => /idle/i.test(p)));
  });
}

test('a stopping loop with a task building never says "of 0"', async (t) => {
  const w = await world(t);
  w.build();
  w.s.db.exec("UPDATE loops SET state='stopping'");
  assert.deepEqual(await w.plain(), ['Engineers at work: 1.']);
});

test('handing out and finishing a look job each publish loops', (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged', merged_at=? WHERE id='N-1'").run(c.now);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'B' }]), c.now);
  const p = PERSON_TEMPLATES['security-auditor']!;
  s.db.prepare("INSERT INTO people (id, project_id, template, name, job_line, instructions, may, runs, provider_id, model_tier, effort) VALUES ('a','p1','security-auditor',?,?,?,?,?,'v1',?,?)")
    .run(p.name, p.job_line, p.instructions, p.may, p.runs, p.model_tier, p.effort);
  placePerson(s.db, 'a');
  c.tick(5000);
  const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  assert.equal((job?.payload as { role_name?: string }).role_name, 'look');
  assert.ok(ctx.seen.some((x) => x.topic === 'loops'), 'handed out');
  ctx.seen.length = 0;
  finishWork(ctx, m.machine_id, job!.id, { result: { outcome: 'ok', answer: { findings_found: [] } } });
  assert.ok(ctx.seen.some((x) => x.topic === 'loops'), 'finished');
});
