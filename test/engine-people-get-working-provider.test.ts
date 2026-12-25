// A team made from a preset can work at once: its people get the provider a machine reports as working. Before, every job
// of a new install ended "No provider is set for this work" until each person was given a provider by hand (found by the
// first real install, 2026-12-25).
import test from 'node:test';
import assert from 'node:assert/strict';
import { addPeopleOfPreset, addPersonFromTemplate } from '../server/engine/team.ts';
import { setup } from './helpers/server.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';

const CLAUDE_OK = { kind: 'claude-code', ok: true, tech: 'ok', plain: 'Ready.', edits: true };

test('people made before any provider worked get it at the hello, and people made after get it at once', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, {});
  addPeopleOfPreset(s.db, 'p1', 'prototype-crew');
  const before = all<{ provider_id: string | null }>(s.db, "SELECT provider_id FROM people WHERE project_id='p1'");
  assert.ok(before.length > 0);
  assert.ok(before.every((p) => p.provider_id === null), 'no provider works yet, so nobody has one');

  const r = await s.withToken(m.token, 'POST', '/api/runner/hello', { version: '1', os: 'linux', cores: 4, mem_mb: 8000, providers: [CLAUDE_OK], in_flight: [] });
  assert.equal(r.status, 200);
  const claude = one<{ id: string }>(s.db, "SELECT id FROM providers WHERE kind='claude-code'").id;
  const after = all<{ provider_id: string | null }>(s.db, "SELECT provider_id FROM people WHERE project_id='p1'");
  assert.ok(after.every((p) => p.provider_id === claude), 'everybody gets the provider the machine reports as working');

  const added = addPersonFromTemplate(s.db, 'p1', 'reviewer');
  assert.ok(added);
  assert.equal(one<{ provider_id: string | null }>(s.db, 'SELECT provider_id FROM people WHERE id=?', added).provider_id, claude);
});

test('a provider the machine reports as not working is given to nobody, and a chosen provider is kept', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, {});
  addPeopleOfPreset(s.db, 'p1', 'prototype-crew');
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('own','openai-compat','Mine','[]',1)").run();
  const chosen = one<{ id: string }>(s.db, "SELECT id FROM people WHERE project_id='p1' ORDER BY sort LIMIT 1").id;
  s.db.prepare("UPDATE people SET provider_id='own' WHERE id=?").run(chosen);

  await s.withToken(m.token, 'POST', '/api/runner/hello', { version: '1', os: 'linux', cores: 4, mem_mb: 8000, providers: [{ ...CLAUDE_OK, ok: false }], in_flight: [] });
  const others = all<{ provider_id: string | null }>(s.db, "SELECT provider_id FROM people WHERE project_id='p1' AND id<>?", chosen);
  assert.ok(others.every((p) => p.provider_id === null), 'a provider that does not work is not handed out');

  await s.withToken(m.token, 'POST', '/api/runner/hello', { version: '1', os: 'linux', cores: 4, mem_mb: 8000, providers: [CLAUDE_OK], in_flight: [] });
  assert.equal(one<{ provider_id: string | null }>(s.db, 'SELECT provider_id FROM people WHERE id=?', chosen).provider_id, 'own', 'a chosen provider stays');
});
