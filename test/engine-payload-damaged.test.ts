// A damaged stored model list, path list or failed-check result must not stop a build payload.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload, lastFailure } from '../server/engine/payload.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, seedProject } from './helpers/engine.ts';

function world() {
  const s = setup(); const c = clock();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1','N-1',1,?)").run(c.now);
  return s;
}

/** Writes a value the columns' own checks would refuse, as an older or hand-edited database may hold it. */
function damage(db: any, sql: string, ...args: (string | number)[]) {
  db.exec('PRAGMA ignore_check_constraints = ON');
  try { db.prepare(sql).run(...args); } finally { db.exec('PRAGMA ignore_check_constraints = OFF'); }
}

test('a provider whose model list is damaged gives no listed model and does not throw', () => {
  const s = world();
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','c',1)").run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('e1','p1','engineer','Ada','v1')").run();
  s.db.prepare("UPDATE tasks SET assignee_person_id='e1' WHERE id='N-1'").run();
  for (const bad of ['not json', '{}', '[{"tier":1}]', '[null,5,{"id":"x"}]']) {
    damage(s.db, "UPDATE providers SET models=? WHERE id='v1'", bad);
    const p = buildPayload(s.db, 'build', 'N-1', 'a1') as any;
    assert.equal(p.role.model, null, bad);
    assert.equal(p.role.provider_kind, 'claude-code', bad);
  }
  damage(s.db, "UPDATE providers SET models=? WHERE id='v1'", '[3,{"id":"m1","tier":"standard"}]');
  assert.equal((buildPayload(s.db, 'build', 'N-1', 'a1') as any).role.model, 'm1');
});

test('a path list that is not JSON is sent as it is, not a list, and does not throw', () => {
  const s = world();
  damage(s.db, "UPDATE projects SET owner_only_paths=? WHERE id='p1'", 'not json');
  const p = buildPayload(s.db, 'checks', 'N-1', 'a1') as any;
  assert.equal(Array.isArray(p.guard?.ownerOnlyGlobs ?? p.ownerOnlyGlobs), false);
});

test('lastFailure ignores a non-text output tail and blocks that are not objects with text', () => {
  const s = world();
  s.db.prepare("UPDATE attempts SET ended_at=2, outcome='checks_failed', fail_tech='boom' WHERE id='a1'").run();
  s.db.prepare("INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, created_at, result) VALUES ('j1','checks','N-1','a1','p1',1,?)")
    .run(JSON.stringify({ failed: { output_tail: 12 }, blocks: [null, 5, { tech: 7 }, { tech: 'ok' }], detail: 9 }));
  const text = lastFailure(s.db, 'N-1') ?? '';
  assert.match(text, /- ok/);
  assert.doesNotMatch(text, /Output of the failing command/);
  assert.equal(text.split('\n').filter((l) => l.startsWith('- ')).length, 1);
});
