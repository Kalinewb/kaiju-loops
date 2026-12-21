// A usage limit holds the person who will really build the task, the one the rules of "Who gets what" pick, and not
// the one the task happened to have before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { WAIT_CODES } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const RESET = T0 + 90 * MIN;

/** Two engineers on two providers, a rule sending every task to Bo (second provider), and N-1 given to Ada (first provider). */
function world(rules: boolean) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  for (const [id, kind] of [['v1', 'claude-code'], ['v2', 'openai-compat']]) s.db.prepare('INSERT INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(id, kind, kind, T0);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, sort) VALUES ('e1','p1','engineer','Ada','v1',1)").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, sort) VALUES ('e2','p1','engineer','Bo','v2',2)").run();
  if (rules) s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, label_tech, label_plain) VALUES ('r','p1',1,'{}','e2','Tech r','Everything goes to Bo')").run();
  s.db.prepare("UPDATE tasks SET assignee_person_id='e1' WHERE id='N-1'").run();
  /** A limit that a build on this provider hit earlier and that lifts at RESET. */
  const hit = (kind: string) => {
    s.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, payload, state, created_at, started_at, ended_at, result) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(`old-${kind}`, 'build', 'p1', m.machine_id, JSON.stringify({ role: { provider_kind: kind } }), 'done', T0 - MIN, T0 - MIN, T0 - 1,
        JSON.stringify({ outcome: 'limit', files_changed: [], limit: { window: 'five_hour', tech: 'limit', resets_at: RESET } }));
  };
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const wait = () => one<any>(s.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  return { s, c, claim, hit, wait };
}

test('a rule that moves the task to a held provider makes it wait, with the cause written', (t) => {
  const w = world(true); t.after(w.s.close);
  w.hit('openai-compat');
  assert.equal(w.claim(), null);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  const p = w.wait();
  assert.equal(p.phase, 'waiting_limit');
  assert.ok(WAIT_CODES.includes(p.cause_code));
  assert.ok(p.cause_tech && p.cause_plain && p.cause_tech !== p.cause_plain);
  assert.match(p.cause_plain, /usage limit/);
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='build' AND state<>'done'").length, 0);
});

test('only the task\'s previous provider held: the person the rule picks takes it', (t) => {
  const w = world(true); t.after(w.s.close);
  w.hit('claude-code');
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'build');
  assert.equal(one<any>(w.s.db, "SELECT assignee_person_id AS a FROM tasks WHERE id='N-1'").a, 'e2');
});

test('with no stored rules the default rules decide the person, and their provider is the one judged', (t) => {
  const w = world(false); t.after(w.s.close);
  w.s.db.prepare("UPDATE tasks SET assignee_person_id=NULL WHERE id='N-1'").run();
  w.hit('claude-code'); // the first working engineer, Ada, is the default person
  assert.equal(w.claim(), null);
  assert.equal(w.wait().phase, 'waiting_limit');
});

test('when the hold lifts the claim starts the build', (t) => {
  const w = world(true); t.after(w.s.close);
  w.hit('openai-compat');
  assert.equal(w.claim(), null);
  w.c.now = RESET;
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'build');
  assert.equal(w.wait().phase, 'building');
});

test('when the rules pick nobody, the task\'s own person is judged: their held provider makes it wait', (t) => {
  const w = world(false); t.after(w.s.close);
  w.s.db.prepare('UPDATE people SET working=0').run(); // nobody is working, so the rules have nobody to pick
  w.hit('claude-code'); // N-1 belongs to Ada, on the held provider
  assert.equal(w.claim(), null);
  const p = w.wait();
  assert.equal(p.phase, 'waiting_limit');
  assert.ok(p.cause_tech && p.cause_plain);
});
