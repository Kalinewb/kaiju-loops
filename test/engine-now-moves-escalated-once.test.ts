// GET /api/now: a claim that goes to a stronger setting records two events with the same words, and the team's moves
// say it once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { MOVES_MAX } from '../server/routes/now.ts';
import type { NowAnswer } from '../shared/now.ts';
import { T0, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = T0 - 10 * 60 * 60_000;

async function world(t: { after: (f: () => void) => void }) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const ctx = makeCtx(s.db, c);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id); // p1, task N-1
  s.db.prepare("INSERT INTO people (id, project_id, template, name, working, model_tier, sort) VALUES ('e1','p1','engineer','Ada',1,'standard',0)").run();
  // A rule with the standard setting, so that the failures are what takes the claim to a stronger one.
  s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, tier, label_tech, label_plain) VALUES ('r','p1',1,'{}','e1','standard','Rule','Rule')").run();

  /** Claims N-1 as a task that has failed this many times, at a moment of its own. */
  const claim = (failures: number) => {
    c.now += 60_000;
    s.db.prepare("UPDATE phases SET ended_at=? WHERE task_id='N-1' AND ended_at IS NULL").run(c.now);
    s.db.prepare("UPDATE attempts SET ended_at=?, outcome='stopped' WHERE task_id='N-1' AND ended_at IS NULL").run(c.now);
    s.db.prepare("UPDATE jobs SET state='done'").run();
    s.db.prepare("UPDATE tasks SET stage='ready', attempts_count=? WHERE id='N-1'").run(failures);
    assert.ok(claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 }), 'the task was claimed');
  };
  const events = () => all<{ kind: string; text_code: string; text_plain: string; at: number }>(s.db,
    "SELECT kind, text_code, text_plain, at FROM events WHERE task_id='N-1' AND kind IN ('assigned','escalated') ORDER BY at, rowid");
  const plains = async (query = '') => {
    const r = await s.call('GET', `/api/now?since=${DAY}${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).moves.map((x) => x.text.plain);
  };
  const ev = (id: string, at: number, kind: string, code: string | null, plain: string) =>
    s.db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain) VALUES (?,?,'p1','N-1','system',?,?,'tech',?)").run(id, at, kind, code, plain);
  return { claim, events, plains, ev };
}

const times = (list: string[], end: string) => list.filter((x) => x.endsWith(end)).length;

test('an escalated claim stores both events and the moves say it once, with all projects and with its own', async (t) => {
  const w = await world(t);
  w.claim(2);
  const stored = w.events();
  assert.deepEqual(stored.map((e) => [e.kind, e.text_code]), [['assigned', 'assign_escalated'], ['escalated', 'assign_escalated']]);
  assert.equal(stored[0].at, stored[1].at);
  assert.equal(stored[0].text_plain, stored[1].text_plain);
  assert.equal(times(await w.plains(), stored[0].text_plain), 1);
  assert.equal(times(await w.plains('&project=p1'), stored[0].text_plain), 1);
});

test('a normal claim still shows who got the task', async (t) => {
  const w = await world(t);
  w.claim(0);
  const stored = w.events();
  assert.deepEqual(stored.map((e) => e.kind), ['assigned']);
  assert.equal(times(await w.plains(), stored[0].text_plain), 1);
});

test('two escalated claims at different times show two lines', async (t) => {
  const w = await world(t);
  w.claim(2);
  w.claim(2);
  const stored = w.events();
  assert.equal(stored.length, 4);
  assert.equal(stored[0].text_plain, stored[2].text_plain);
  assert.equal(times(await w.plains(), stored[0].text_plain), 2);
});

test('an assigned line is left out only when an escalated one with the same code says it at the same moment', async (t) => {
  const w = await world(t);
  w.ev('a', T0 + 1, 'assigned', 'assign_escalated', 'Alone.');
  w.ev('b', T0 + 2, 'assigned', 'assign_escalated', 'Another moment.');
  w.ev('c', T0 + 3, 'escalated', 'assign_escalated', 'Stronger.');
  w.ev('d', T0 + 4, 'assigned', 'assign_free', 'Other words.');
  w.ev('e', T0 + 4, 'escalated', 'assign_escalated', 'Stronger again.');
  w.ev('f', T0 + 5, 'assigned', null, 'No code.');
  w.ev('g', T0 + 5, 'escalated', 'assign_escalated', 'Stronger still.');
  const list = await w.plains();
  for (const line of ['Alone.', 'Another moment.', 'Stronger.', 'Other words.', 'Stronger again.', 'No code.', 'Stronger still.']) {
    assert.equal(times(list, line), 1, line);
  }
});

test('a line that is left out takes no place in the list', async (t) => {
  const w = await world(t);
  for (let i = 0; i < MOVES_MAX; i++) w.ev(`old${i}`, T0 + i, 'moved', 'x', `Older ${i}.`);
  for (let i = 0; i < 10; i++) {
    w.ev(`a${i}`, T0 + 1000 + i, 'assigned', 'assign_escalated', `Pair ${i}.`);
    w.ev(`b${i}`, T0 + 1000 + i, 'escalated', 'assign_escalated', `Pair ${i}.`);
  }
  const list = await w.plains();
  assert.equal(list.length, MOVES_MAX);
  assert.equal(list.filter((x) => x.includes('Pair ')).length, 10);
});
