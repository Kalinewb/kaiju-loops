import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { filesOverlap } from '../shared/pick.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const ANSWER = {
  decision: 'now', size: 'S', risk: 'low', priority: 'medium', priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx'],
};

function world(stage: 'prototype' | 'development' | 'maintained' = 'development') {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  seedProject(s.db, joinMachine(s.db).machine_id, { projectStage: stage });
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  c.tick(5000);
  const row = () => one<any>(s.db, "SELECT * FROM tasks WHERE id='N-2'");
  const snapshot = () => ['tasks', 'phases', 'events', 'changes', 'jobs', 'questions'].map((t) => all(s.db, `SELECT * FROM ${t}`));
  return { s, ctx, row, snapshot };
}

test('a path that names the whole repository is refused and writes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  for (const file of ['.', './', '././', ' . ', './.']) {
    const before = w.snapshot();
    const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, files: [file] });
    assert.ok(!r.ok, JSON.stringify(file));
    assert.equal(r.code, 'triage_invalid');
    assert.deepEqual(w.snapshot(), before);
  }
});

test('a home or absolute path is still refused after "./" is stripped', (t) => {
  const w = world(); t.after(w.s.close);
  for (const file of ['./~/.ssh/id_rsa', './~', './../x', '~/x', '/etc/passwd']) {
    const before = w.snapshot();
    const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, files: [file] });
    assert.ok(!r.ok, file);
    assert.equal(r.code, 'triage_invalid');
    assert.deepEqual(w.snapshot(), before);
  }
});

test('doubled slashes, inner "/./" and a trailing "/." are normalised, and then overlap under the shared rule', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, files: ['server//db.ts', 'server/./db.ts', 'web/./src/.'] });
  assert.ok(r.ok);
  const files = JSON.parse(w.row().files) as string[];
  assert.deepEqual(files, ['server/db.ts', 'web/src']);
  assert.ok(filesOverlap({ files, solo: false }, { files: ['server/db.ts'], solo: false }));
  assert.ok(filesOverlap({ files, solo: false }, { files: ['web/src/battery.tsx'], solo: false }));
});

test('L in development is held, keeping its shape, with a cause in both wordings', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, size: 'L' });
  assert.ok(r.ok);
  assert.equal(r.stage, 'held');
  assert.equal(r.text.code, 'triage_too_big');
  assert.match(r.text.tech, /size L/);
  assert.match(r.text.tech, /limit of M/);
  assert.match(r.text.plain, /too big to build in one go/);
  assert.match(r.text.plain, /split into smaller tasks/);
  assert.doesNotMatch(r.text.plain, /N-2|\.ts|\bL\b/);
  const row = w.row();
  assert.equal(row.stage, 'held');
  assert.equal(row.size, 'L');
  assert.equal(row.risk, 'low');
  assert.deepEqual(JSON.parse(row.checks), ANSWER.checks);
  assert.deepEqual(JSON.parse(row.files), ANSWER.files);
  const phase = one<any>(w.s.db, "SELECT * FROM phases WHERE task_id='N-2' AND phase='held'");
  assert.equal(phase.cause_code, 'triage_too_big');
  assert.equal(phase.cause_tech, r.text.tech);
  assert.equal(phase.cause_plain, r.text.plain);
  const event = one<any>(w.s.db, "SELECT * FROM events WHERE task_id='N-2'");
  assert.equal(event.text_code, 'triage_too_big');
  assert.equal(event.text_plain, r.text.plain);
});

test('M in a maintained project is held', (t) => {
  const w = world('maintained'); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, size: 'M' });
  assert.ok(r.ok);
  assert.equal(r.stage, 'held');
  assert.match(r.text.tech, /limit of S/);
});

test('M in development that touches a sensitive area is held', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs) VALUES ('a1', 'p1', 'login and tokens', '[\"server/auth*\"]')").run();
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, size: 'M', files: ['server/auth.ts'] });
  assert.ok(r.ok);
  assert.equal(r.stage, 'held');
  assert.equal(r.text.code, 'triage_too_big');
});

test('L in a prototype and M in development become ready', (t) => {
  const p = world('prototype'); t.after(p.s.close);
  const a = applyTriage(p.ctx, 'N-2', { ...ANSWER, size: 'L' });
  assert.ok(a.ok);
  assert.equal(a.stage, 'ready');
  const d = world(); t.after(d.s.close);
  const b = applyTriage(d.ctx, 'N-2', { ...ANSWER, size: 'M' });
  assert.ok(b.ok);
  assert.equal(b.stage, 'ready');
  assert.equal(d.row().stage, 'ready');
});
