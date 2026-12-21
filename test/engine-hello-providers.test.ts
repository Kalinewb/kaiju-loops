// A runner's hello creates the provider row of a kind the server does not have yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hello } from '../server/engine/machines.ts';
import { parseHello } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, all, clock, joinMachine, one, seedProject } from './helpers/engine.ts';

const report = (providers: { kind: string; ok: boolean; tech?: string; plain?: string }[]) => {
  const r = parseHello({
    version: '1', os: 'linux', cores: 4, mem_mb: 8000, labels: [], in_flight: [],
    providers: providers.map((p) => ({ tech: 'tech note', plain: 'Claude is connected.', ...p })),
  });
  assert.ok(r.ok);
  return r.value;
};

test('a first hello creates the provider row and the machine\'s row for it', (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const m = joinMachine(s.db);
  hello(s.db, m.machine_id, report([{ kind: 'claude-code', ok: true }]), c.now, 120_000);
  const rows = all<any>(s.db, 'SELECT * FROM providers');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'claude-code'); assert.equal(rows[0].name, 'Claude'); assert.equal(rows[0].models, '[]');
  assert.equal(rows[0].base_url, null); assert.equal(rows[0].created_at, c.now);
  const mp = all<any>(s.db, 'SELECT * FROM machine_providers');
  assert.equal(mp.length, 1); assert.equal(mp[0].provider_id, rows[0].id); assert.equal(mp[0].ok, 1); assert.equal(mp[0].note_plain, 'Claude is connected.');
});

test('a second hello and a second machine add no provider row, and the machine gets its own', (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const a = joinMachine(s.db, 'A'); const b = joinMachine(s.db, 'B');
  const req = report([{ kind: 'claude-code', ok: true }]);
  hello(s.db, a.machine_id, req, c.now, 120_000);
  hello(s.db, a.machine_id, req, c.tick(), 120_000);
  hello(s.db, b.machine_id, req, c.tick(), 120_000);
  assert.equal(all(s.db, 'SELECT 1 FROM providers').length, 1);
  assert.equal(all(s.db, 'SELECT 1 FROM machine_providers').length, 2);
  assert.equal(all(s.db, 'SELECT 1 FROM machine_providers WHERE machine_id=?', b.machine_id).length, 1);
});

test('a provider that is not connected is still a provider', (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db);
  hello(s.db, m.machine_id, report([{ kind: 'codex-cli', ok: false }]), T0, 120_000);
  assert.equal(one<any>(s.db, 'SELECT name FROM providers').name, 'Codex');
  assert.equal(one<any>(s.db, 'SELECT ok FROM machine_providers').ok, 0);
});

test('fake and openai-compat kinds create no row and do not throw', (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db);
  hello(s.db, m.machine_id, report([{ kind: 'fake', ok: true }, { kind: 'openai-compat', ok: true }]), T0, 120_000);
  assert.equal(all(s.db, 'SELECT 1 FROM providers').length, 0);
  assert.equal(all(s.db, 'SELECT 1 FROM machine_providers').length, 0);
});

test('a name the owner changed is kept', (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('pv1','claude-code','My Claude',?)").run(T0);
  hello(s.db, m.machine_id, report([{ kind: 'claude-code', ok: true }]), T0 + 5, 120_000);
  assert.equal(all(s.db, 'SELECT 1 FROM providers').length, 1);
  assert.equal(one<any>(s.db, 'SELECT name FROM providers').name, 'My Claude');
});

test('the people route offers the new provider as a choice', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db); seedProject(s.db, m.machine_id);
  hello(s.db, m.machine_id, report([{ kind: 'claude-code', ok: true }]), T0, 120_000);
  const id = one<any>(s.db, 'SELECT id FROM providers').id;
  const res = await s.call('GET', '/api/projects/p1/people');
  assert.deepEqual(res.json.choices.providers, [{ value: id, label: 'Claude' }]);
});
