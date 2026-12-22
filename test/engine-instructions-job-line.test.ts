// An edit to 'What should this person do?' reaches the work of a person who already has full instructions, such as every
// ready-made one. An untouched ready-made person is told exactly their full instructions.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { BuildPayload, ReviewPayload, RolePayload } from '../shared/runner-api.ts';
import { personInstructions } from '../server/engine/instructions.ts';
import { buildPayload } from '../server/engine/payload.ts';
import { claimWork } from '../server/engine/claim.ts';
import { addPeopleOfPreset } from '../server/engine/team.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const LINE = 'Ask me before you change how payments work.';

interface Person { id: string; instructions: string; job_line: string }

function world(t: test.TestContext, preset: string) {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  addPeopleOfPreset(s.db, 'p1', preset);
  const person = (template: string) => one<Person>(s.db, `SELECT id, instructions, job_line FROM people WHERE project_id='p1' AND template='${template}'`);
  const patch = async (id: string, jobLine: string) => {
    await s.login();
    const res = await s.call('PATCH', `/api/people/${id}`, { job_line: jobLine });
    assert.equal(res.status, 200);
    return res.headers.get('x-change-id')!;
  };
  const undo = async (change: string) => assert.equal((await s.call('POST', `/api/undo/${change}`)).status, 200);
  return { s, m, person, patch, undo };
}

/** The "Product team" with one built task, N-1, assigned to its engineer. */
function teamWorld(t: test.TestContext) {
  const w = world(t, 'product-team');
  const engineer = w.person('engineer');
  const reviewer = w.person('reviewer');
  assert.ok(engineer.instructions && engineer.job_line && reviewer.instructions && reviewer.job_line, 'the preset wrote both texts');
  w.s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, head_sha, base_sha, files_changed) VALUES ('a1','N-1',1,?,'abc','def',?)")
    .run(clock().now, JSON.stringify(['README.md']));
  w.s.db.prepare("UPDATE tasks SET assignee_person_id=? WHERE id='N-1'").run(engineer.id);
  const build = () => (buildPayload(w.s.db, 'build', 'N-1', 'a1') as BuildPayload).instructions;
  const review = () => (buildPayload(w.s.db, 'review', 'N-1', 'a1') as ReviewPayload).instructions;
  return { ...w, engineer, reviewer, build, review };
}

test('an untouched ready-made engineer and reviewer are told exactly their full instructions', (t) => {
  const w = teamWorld(t);
  assert.equal(w.build(), w.engineer.instructions);
  assert.equal(w.review(), w.reviewer.instructions);
});

test('an edited job line goes before the full instructions in the build and the review, and Undo takes it out', async (t) => {
  const w = teamWorld(t);
  for (const [person, told] of [[w.engineer, w.build], [w.reviewer, w.review]] as const) {
    const change = await w.patch(person.id, `  ${LINE}\n`);
    assert.equal(told(), `${LINE}\n\n${person.instructions}`);
    await w.undo(change);
    assert.equal(told(), person.instructions);
  }
});

test("a triage job carries the product manager's edited job line in the instructions, not in the prompt", async (t) => {
  const w = world(t, 'prototype-crew');
  const pm = w.person('product-manager');
  await w.patch(pm.id, LINE);
  w.s.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-1'").run();
  const c = clock(); c.tick(5000);
  const job = claimWork(makeCtx(w.s.db, c), w.m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(job, 'a job was handed out');
  const payload = job.payload as RolePayload;
  assert.equal(payload.role_name, 'pm');
  assert.equal(payload.instructions, `${LINE}\n\n${pm.instructions}`);
  assert.ok(!payload.prompt.includes(LINE));
});

test('a job line that the full instructions already contain is sent once', (t) => {
  const w = teamWorld(t);
  w.s.db.prepare('UPDATE people SET instructions=?, job_line=? WHERE id=?').run(`Be careful.\n${LINE}`, ` ${LINE} `, w.engineer.id);
  assert.equal(w.build(), `Be careful.\n${LINE}`);
});

test('a person whose template has no ready-made text is told both texts', (t) => {
  const w = world(t, 'prototype-crew');
  for (const template of ['custom', 'toString']) {
    w.s.db.prepare("INSERT INTO people (id, project_id, template, name, instructions, job_line) VALUES (?,'p1',?,?,'Be careful.',?)")
      .run(template, template, template, LINE);
    assert.equal(personInstructions(w.s.db, template), `${LINE}\n\nBe careful.`, template);
  }
});
