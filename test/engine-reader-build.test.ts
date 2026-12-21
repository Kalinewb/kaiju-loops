// A build is not given to a person whose provider kind this machine reported as unable to edit files; the task waits and says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { hello } from '../server/engine/machines.ts';
import { WAIT_CODES, words } from '../shared/words.ts';
import { parseHello } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

/** Ada edits (v1), Bo only reads (v2). The rules give the docs task N-2 to Ada and everything else, N-1, to Bo. */
function world(providers: { kind: string; edits?: boolean }[] = [{ kind: 'claude-code', edits: true }, { kind: 'openai-compat', edits: false }]) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  addTask(s.db, 'N-2', 2, { files: ['two'], kind: 'docs' });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  for (const [id, kind] of [['v1', 'claude-code'], ['v2', 'openai-compat']]) s.db.prepare('INSERT INTO providers (id, kind, name, created_at) VALUES (?,?,?,?)').run(id, kind, kind, T0);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, sort) VALUES ('e1','p1','engineer','Ada','v1',1)").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, sort) VALUES ('e2','p1','engineer','Bo','v2',2)").run();
  s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, label_tech, label_plain) VALUES ('r1','p1',1,?,'e1','Tech r','Docs go to Ada')").run(JSON.stringify({ kind: 'docs' }));
  s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, label_tech, label_plain) VALUES ('r2','p1',2,'{}','e2','Tech r','Everything else goes to Bo')").run();
  const say = (list: { kind: string; edits?: boolean }[]) => {
    const req = parseHello({ version: '1', os: 'linux', cores: 1, mem_mb: 1, providers: list.map((p) => ({ ...p, ok: true, tech: 't', plain: 'p' })), in_flight: [] });
    assert.ok(req.ok);
    hello(s.db, m.machine_id, req.value, c.now, 120_000);
  };
  say(providers);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const wait = (id = 'N-1') => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  return { s, c, m, claim, wait, say };
}

const taskOf = (j: any) => j.payload.task.id as string;

test('no attempt or model run for a task whose person only reads; another task starts', (t) => {
  const w = world(); t.after(w.s.close);
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'build');
  assert.equal(taskOf(job), 'N-2');
  assert.equal(w.claim(), null);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  assert.equal(all(w.s.db, "SELECT 1 FROM attempts WHERE task_id='N-1'").length, 0);
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE task_id='N-1'").length, 0);
  assert.equal(all(w.s.db, "SELECT 1 FROM model_runs WHERE task_id='N-1'").length, 0);
});

test('the wait has a code, a technical text naming the person and kind, and a plain text without them', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim() && w.claim(), null);
  const p = w.wait();
  assert.equal(p.phase, 'waiting_start');
  assert.equal(p.cause_code, 'waiting_reader');
  assert.ok(WAIT_CODES.includes(p.cause_code));
  assert.match(p.cause_tech, /Bo/); assert.match(p.cause_tech, /openai-compat/);
  assert.match(p.cause_plain, /read but not change files/);
  assert.match(p.cause_plain, /someone else/);
  assert.doesNotMatch(p.cause_plain, /Bo|openai|compat|N-1|v2/);
  assert.notEqual(p.cause_tech, p.cause_plain);
  assert.ok(words('waiting_reader', { person: 'Bo', kind: 'k' }).plain);
});

test('asking again does not rewrite the wait, and slot or dependency waits do not replace it', (t) => {
  const w = world(); t.after(w.s.close);
  w.claim(); w.claim();
  const first = w.wait();
  w.c.tick(60_000); w.claim(); w.c.tick(60_000); w.claim();
  assert.equal(w.wait().id, first.id);
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-1' AND cause_code='waiting_reader'").length, 1);
});

test('a review is still handed to the reading provider', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-9', 9, { stage: 'review', files: ['nine'] });
  w.s.db.prepare("INSERT INTO jobs (id, kind, task_id, project_id, machine_id, payload, state, created_at) VALUES ('rv','review','N-9','p1',?,?,'queued',?)")
    .run(w.m.machine_id, JSON.stringify({ kind: 'review', task_id: 'N-9', role: { provider_kind: 'openai-compat' } }), T0);
  const job = w.claim()!;
  assert.equal(job.id, 'rv');
  assert.equal(job.payload.kind, 'review');
});

test('after the person\'s provider changes, the task is claimed', (t) => {
  const w = world(); t.after(w.s.close);
  w.claim(); assert.equal(w.claim(), null);
  w.s.db.prepare("UPDATE people SET provider_id='v1' WHERE id='e2'").run();
  const job = w.claim()!;
  assert.equal(taskOf(job), 'N-1');
  assert.equal(w.wait().phase, 'building');
});

test('when the machine reports that the kind edits, the task is claimed', (t) => {
  const w = world(); t.after(w.s.close);
  w.claim(); assert.equal(w.claim(), null);
  w.say([{ kind: 'openai-compat', edits: true }]);
  assert.equal(taskOf(w.claim()!), 'N-1');
});

test('an old hello without edits behaves as before, and does not undo a known answer', (t) => {
  const w = world([{ kind: 'claude-code' }, { kind: 'openai-compat' }]); t.after(w.s.close);
  const ids = [taskOf(w.claim()!), taskOf(w.claim()!)].sort();
  assert.deepEqual(ids, ['N-1', 'N-2']);
  assert.equal(all(w.s.db, "SELECT 1 FROM settings WHERE key LIKE 'provider_edits:%'").length, 0);
  const x = world(); t.after(x.s.close);
  x.say([{ kind: 'openai-compat' }]);
  assert.equal(x.claim() && x.claim(), null, 'an answer given earlier stands when a later hello leaves it out');
});

test('a task with no provider kind and a kind never reported behave as today', (t) => {
  const w = world([{ kind: 'claude-code', edits: true }]); t.after(w.s.close);
  const ids = [taskOf(w.claim()!), taskOf(w.claim()!)].sort();
  assert.deepEqual(ids, ['N-1', 'N-2'], 'openai-compat was never reported');
  const x = world(); t.after(x.s.close);
  x.s.db.prepare("UPDATE people SET provider_id=NULL WHERE id='e2'").run();
  x.s.db.prepare('DELETE FROM assign_rules').run();
  x.s.db.prepare("UPDATE people SET working=0").run();
  x.s.db.prepare("UPDATE tasks SET assignee_person_id=NULL").run();
  assert.ok(x.claim());
});
