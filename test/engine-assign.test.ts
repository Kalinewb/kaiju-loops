// "Who gets what" at the claim: the project's rules decide who takes a ready task and on which setting, and the reason is
// recorded with its code and both wordings on the task and on its event.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { readMatch } from '../server/engine/assign.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject, T0 } from './helpers/engine.ts';

interface Person { id: string; template?: string; name?: string; working?: number; tier?: string; sort?: number }
interface Rule { id: string; sort: number; match: string; person?: string | null; tier?: string | null }

/** A running loop with one ready task, N-1, and these people and rules. */
function world(o: { people?: Person[]; rules?: Rule[]; task?: Record<string, string | number | null>; files?: string[] } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: o.files ?? ['src/page.ts'] });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  for (const p of o.people ?? []) {
    s.db.prepare('INSERT INTO people (id, project_id, template, name, working, model_tier, sort) VALUES (?,?,?,?,?,?,?)')
      .run(p.id, 'p1', p.template ?? 'engineer', p.name ?? `Name of ${p.id}`, p.working ?? 1, p.tier ?? 'standard', p.sort ?? 0);
  }
  for (const r of o.rules ?? []) {
    s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, tier, label_tech, label_plain) VALUES (?,'p1',?,?,?,?,?,?)")
      .run(r.id, r.sort, r.match, r.person === undefined ? 'e1' : r.person, r.tier ?? null, `Tech ${r.id}`, `Plain wording of ${r.id}`);
  }
  for (const [column, value] of Object.entries(o.task ?? {})) s.db.prepare(`UPDATE tasks SET ${column}=? WHERE id='N-1'`).run(value);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  return { s, ctx, claim };
}

const task = (w: ReturnType<typeof world>) => one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
const attempt = (w: ReturnType<typeof world>) => one<any>(w.s.db, "SELECT * FROM attempts WHERE task_id='N-1' ORDER BY n DESC LIMIT 1");
const assigned = (w: ReturnType<typeof world>) => one<any>(w.s.db, "SELECT * FROM events WHERE task_id='N-1' AND kind='assigned'");
const ENGINEERS: Person[] = [{ id: 'e1', name: 'Ada' }, { id: 'e2', name: 'Bo' }];

test('the first rule that holds wins, in the order stored, whatever order the rows were added in', () => {
  const w = world({ people: ENGINEERS, rules: [
    { id: 'later', sort: 2, match: '{}', person: 'e2', tier: 'small' },
    { id: 'first', sort: 1, match: '{}', person: 'e1', tier: 'strong' },
  ] });
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'build');
  assert.equal(task(w).assignee_person_id, 'e1');
  assert.equal(attempt(w).person_id, 'e1');
  assert.equal(attempt(w).tier, 'strong');
  assert.equal((job.payload as BuildPayload).role.tier, 'strong');
  assert.equal(task(w).assign_reason_code, 'assign_rule');
  assert.match(task(w).assign_reason_tech, /rule 1 "Tech first"/);
});

test('a rule with failed_min holds once the task has failed that many times, and not before', () => {
  const rules = [
    { id: 'failed', sort: 1, match: '{"failed_min":2}', person: 'e2', tier: 'strong' },
    { id: 'rest', sort: 2, match: '{}', person: 'e1' },
  ];
  const fresh = world({ people: ENGINEERS, rules });
  fresh.claim();
  assert.equal(task(fresh).assignee_person_id, 'e1', 'no failure yet: the second rule');

  const failed = world({ people: ENGINEERS, rules, task: { attempts_count: 2 } });
  failed.claim();
  assert.equal(task(failed).assignee_person_id, 'e2');
  assert.match(task(failed).assign_reason_plain, /has failed 2 times/);
});

test('a rule for a sensitive area holds when the planned files hit that area, whatever the case of its name', () => {
  const area = (w: ReturnType<typeof world>) => w.s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs) VALUES ('a1','p1','Database','[\"server/migrations/*\"]')").run();
  const rules = [
    { id: 'db', sort: 1, match: '{"area":"database"}', person: 'e2', tier: 'strong' },
    { id: 'rest', sort: 2, match: '{}', person: 'e1' },
  ];
  const hit = world({ people: ENGINEERS, rules, files: ['server/migrations/002-more.ts'] });
  area(hit); hit.claim();
  assert.equal(task(hit).assignee_person_id, 'e2');
  assert.equal(attempt(hit).tier, 'strong');

  const miss = world({ people: ENGINEERS, rules, files: ['web/src/App.tsx'] });
  area(miss); miss.claim();
  assert.equal(task(miss).assignee_person_id, 'e1', 'the planned files miss the area');
});

test('a rule whose match cannot be read is skipped, never taken for one that matches every task', () => {
  for (const bad of ['not json', '[]', 'null', '{"colour":"red"}', '{"failed_min":"2"}', '{"failed_min":2,"failedMin":2}', '{"size":"XL"}', '{"words":[1]}']) {
    assert.equal(readMatch(bad), null, bad);
  }
  assert.deepEqual(readMatch('{"failed_min":2,"area":" Database ","words":["typo"]}'), { failedMin: 2, area: 'database', words: ['typo'] });

  const w = world({ people: ENGINEERS, rules: [
    { id: 'broken', sort: 1, match: '{"colour":"red"}', person: 'e2', tier: 'strong' },
    { id: 'good', sort: 2, match: '{"kind":"feature"}', person: 'e1', tier: 'small' },
  ] });
  w.claim();
  assert.equal(task(w).assignee_person_id, 'e1');
  assert.equal(attempt(w).tier, 'small');

  const only = world({ people: ENGINEERS, rules: [{ id: 'broken', sort: 1, match: '[]', person: 'e2', tier: 'strong' }] });
  only.claim();
  assert.equal(task(only).assign_reason_code, 'assign_free', 'no rule held');
  assert.equal(attempt(only).tier, 'standard');
});

test('with no rules the defaults are used, each given to the first working person with the template', () => {
  const people: Person[] = [
    { id: 'pm1', template: 'pm', name: 'Pia' },
    { id: 'off', name: 'Off duty', working: 0, sort: 0 },
    { id: 'e1', name: 'Ada', sort: 1 },
    { id: 'e2', name: 'Bo', sort: 2 },
  ];
  const wording = world({ people, task: { title: 'Fix the spacing on the card' } });
  wording.claim();
  assert.equal(task(wording).assignee_person_id, 'e1');
  assert.equal(attempt(wording).tier, 'small', 'the wording rule asks for a lighter setting');
  assert.equal(task(wording).assign_reason_code, 'assign_rule');

  const failed = world({ people, task: { attempts_count: 1 } });
  failed.claim();
  assert.equal(attempt(failed).tier, 'standard', 'everything else: the standard setting');

  const again = world({ people, task: { attempts_count: 2 } });
  again.claim();
  assert.equal(attempt(again).tier, 'strong');
});

test('a rule whose person is gone or not working falls back to the first working engineer', () => {
  const rules = [{ id: 'r', sort: 1, match: '{}', person: 'off', tier: 'small' }];
  const people: Person[] = [{ id: 'off', name: 'Off duty', working: 0 }, { id: 'e1', name: 'Ada', sort: 1 }];
  const idle = world({ people, rules });
  idle.claim();
  assert.equal(task(idle).assignee_person_id, 'e1');
  assert.equal(attempt(idle).tier, 'small');

  const removed = world({ people, rules: [{ id: 'r', sort: 1, match: '{}', person: null }] });
  removed.claim();
  assert.equal(task(removed).assignee_person_id, 'e1');
});

test('with nobody to give the task to, the claim goes as it always did', () => {
  for (const rules of [undefined, [{ id: 'r', sort: 1, match: '{}', person: null, tier: 'strong' }]]) {
    const w = world({ people: [{ id: 'pm1', template: 'pm' }], rules });
    const job = w.claim()!;
    assert.equal(job.payload.kind, 'build');
    assert.equal(task(w).assignee_person_id, null);
    assert.equal(attempt(w).person_id, null);
    assert.equal(attempt(w).tier, 'standard');
    assert.equal(task(w).assign_reason_code, 'assign_free');
    assert.equal(assigned(w).text_code, 'assign_free');
  }
});

test('a task the owner gave to a person keeps them, and says so', () => {
  const w = world({
    people: [...ENGINEERS, { id: 'e3', name: 'Cy', working: 0, tier: 'strong' }],
    rules: [{ id: 'r', sort: 1, match: '{}', person: 'e1', tier: 'small' }],
    task: { assignee_person_id: 'e3', assign_mode: 'manual' },
  });
  w.claim();
  assert.equal(task(w).assignee_person_id, 'e3');
  assert.equal(attempt(w).person_id, 'e3');
  assert.equal(attempt(w).tier, 'strong', "the person's own setting, not the rule's");
  assert.equal(task(w).assign_reason_code, 'assign_manual');
  assert.equal(assigned(w).text_code, 'assign_manual');
  assert.equal(task(w).assign_mode, 'manual');
});

test("the owner's own tier wins over the rule's, and a rule's tier is never written to the task", () => {
  const rules = [{ id: 'r', sort: 1, match: '{}', person: 'e1', tier: 'strong' }];
  const owned = world({ people: ENGINEERS, rules, task: { model_tier: 'small' } });
  owned.claim();
  assert.equal(attempt(owned).tier, 'small');
  assert.equal(task(owned).model_tier, 'small');

  const ruled = world({ people: ENGINEERS, rules });
  ruled.claim();
  assert.equal(attempt(ruled).tier, 'strong');
  assert.equal(task(ruled).model_tier, null, 'the next attempt is judged again');
});

test('a task that has failed twice still goes up a tier, and that reason wins over the rule', () => {
  const w = world({ people: ENGINEERS, rules: [{ id: 'r', sort: 1, match: '{}', person: 'e2', tier: 'standard' }], task: { attempts_count: 2 } });
  w.claim();
  assert.equal(attempt(w).tier, 'strong');
  assert.equal(task(w).assignee_person_id, 'e2', 'the rule still chose the person');
  assert.equal(task(w).assign_reason_code, 'assign_escalated');
  assert.equal(assigned(w).text_code, 'assign_escalated');
});

test('the reason is kept with its code and both wordings on the task and on its event, and the plain one names no id or path', () => {
  const w = world({
    people: ENGINEERS, files: ['server/migrations/002-more.ts'], task: { title: 'Add the owner column to N-1', body: 'See server/migrations/001-first.ts' },
    rules: [{ id: 'db', sort: 1, match: '{"area":"database","kind":"feature"}', person: 'e2', tier: 'strong' }],
  });
  w.s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs) VALUES ('a1','p1','Database','[\"server/migrations/*\"]')").run();
  w.claim();
  const t = task(w); const e = assigned(w);
  assert.equal(t.assign_reason_code, 'assign_rule');
  assert.match(t.assign_reason_tech, /rule 1 "Tech db" matched \(area database, kind feature\)/);
  assert.match(t.assign_reason_plain, /^Your rule decided this: Plain wording of db\. This task touches a part of the project this rule watches/);
  assert.equal(t.assign_reason_plain_by, 'template');
  assert.deepEqual([e.text_code, e.text_tech, e.text_plain], [t.assign_reason_code, t.assign_reason_tech, t.assign_reason_plain]);
  assert.doesNotMatch(t.assign_reason_plain, /N-1|server\/|migrations|\.ts|database|\/|`/);
});

test('a second claim is judged again: the rules changed between two attempts', () => {
  const w = world({ people: ENGINEERS, rules: [{ id: 'r', sort: 1, match: '{}', person: 'e1', tier: 'small' }] });
  w.claim();
  assert.equal(attempt(w).person_id, 'e1');
  w.s.db.prepare("UPDATE tasks SET stage='ready', attempts_count=1 WHERE id='N-1'").run();
  w.s.db.prepare("UPDATE attempts SET ended_at=?, outcome='stopped', counted=0 WHERE task_id='N-1'").run(T0);
  w.s.db.prepare("UPDATE jobs SET state='lost' WHERE task_id='N-1'").run();
  w.s.db.prepare("UPDATE assign_rules SET person_id='e2', tier='strong' WHERE id='r'").run();
  w.ctx.now = () => T0 + 3_600_000;
  w.claim();
  assert.equal(attempt(w).n, 2);
  assert.equal(attempt(w).person_id, 'e2');
  assert.equal(attempt(w).tier, 'strong');
});
