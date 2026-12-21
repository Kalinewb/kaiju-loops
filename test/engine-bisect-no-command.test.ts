// A red main line with no command to search with says so once per red commit, in both wordings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

function world(checkConfig: unknown) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify(checkConfig));
  ['sha0', 'sha1'].forEach((sha, i) => {
    addTask(s.db, `N-${i + 2}`, i + 2, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(T0 - 1000 * (10 - i), sha, `N-${i + 2}`);
  });
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1','sha1','sha0',?,?,'red','[]')").run(T0 - 500, T0 - 400);
  s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(T0 - 400);
  const ob = new Outbox();
  const take = () => takeBisect(ctx, ob, { id: m.machine_id });
  const jobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='bisect'");
  const events = () => all<any>(s.db, "SELECT * FROM events WHERE project_id='p1' AND text_code='bisect_no_command' ORDER BY rowid");
  return { s, take, jobs, events, ob };
}

test('no command to search with: no job, one project event in both wordings, once per red commit', (t) => {
  const w = world({}); t.after(w.s.close);
  assert.equal(w.take(), null);
  assert.equal(w.jobs().length, 0);
  const [e, ...rest] = w.events();
  assert.equal(rest.length, 0);
  assert.equal(e.task_id, null); assert.equal(e.kind, 'red'); assert.equal(e.actor_kind, 'system'); assert.equal(e.text_plain_by, 'template');
  assert.ok(e.text_tech && e.text_plain && e.text_tech !== e.text_plain);
  assert.equal(JSON.parse(e.data).red, 'sha1');
  const sent: any[] = []; w.ob.flush((m) => sent.push(m));
  assert.ok(sent.some((m) => m.topic === 'events'));

  assert.equal(w.take(), null); assert.equal(w.take(), null);
  assert.equal(w.events().length, 1);

  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b2','p1','sha2','sha1',?,?,'red','[]')").run(T0 - 300, T0 - 200);
  assert.equal(w.take(), null);
  const after = w.events();
  assert.equal(after.length, 2);
  assert.equal(JSON.parse(after[1].data).red, 'sha2');
});

test('a project with whole-suite commands still gets its job and no such event', (t) => {
  const w = world({ full: ['npm test'] }); t.after(w.s.close);
  assert.ok(w.take());
  assert.equal(w.jobs().length, 1);
  assert.equal(w.events().length, 0);
});
