// A folder typed under Sensitive areas, without a wildcard, covers what lies in it (shared/risk.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { areaHolds, assessChange, sensitiveHits } from '../shared/risk.ts';
import { words } from '../shared/words.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';

const hits = (glob: string, file: string) => sensitiveHits([file], [{ name: 'data', globs: [glob] }]).length === 1;
const FOLDERS = ['server/db', 'server/db/', 'server/db//', './server/db', './server/db/'];

test('a plain folder covers every path below it, and nothing beside or above another root', () => {
  for (const glob of FOLDERS) {
    for (const file of ['server/db/a.ts', 'server/db/deep/b.ts', './server/db/a.ts']) assert.ok(hits(glob, file), `${glob} ${file}`);
    for (const file of ['server/dbx/a.ts', 'old/server/db/a.ts', 'server/other.ts']) assert.ok(!hits(glob, file), `${glob} ${file}`);
  }
});

test('an entry that names a file covers that file and not a longer name', () => {
  for (const glob of ['server/db.ts', './server/db.ts']) {
    assert.ok(hits(glob, 'server/db.ts'), glob);
    assert.ok(!hits(glob, 'server/db.tsx'), glob);
  }
});

test('a planned pattern counts when its fixed start lies in the folder', () => {
  for (const glob of FOLDERS) {
    for (const entry of ['server/db/*.sql', 'server/db/a.ts', './server/db/*.sql']) assert.ok(hits(glob, entry), `${glob} ${entry}`);
    for (const entry of ['*.md', 'server/dbx/*']) assert.ok(!hits(glob, entry), `${glob} ${entry}`);
  }
});

test('an entry with a wildcard is compared as before', () => {
  assert.ok(hits('**/auth', 'auth'));
  assert.ok(!hits('**/auth', 'auth/login.ts'));
  assert.ok(!hits('server/*.sql', 'server/a.sql/b.ts'));
});

test('a file inside a typed folder raises the stage', () => {
  const got = assessChange({ stage: 'development', risk: 'medium', files: ['server/db/schema.ts'], areas: [{ name: 'data', globs: ['server/db'] }] });
  assert.equal(got.effective, 'maintained');
  assert.equal(got.reason.code, 'risk_raised');
});

test('an area holds a found path by the path, a folder above it or one of the three endings', () => {
  for (const glob of ['server/db', './server/db/', 'server', 'server/', 'server/db*', 'server/db/*', 'server/db/**']) {
    assert.ok(areaHolds([glob], 'server/db'), glob);
    assert.ok(areaHolds(['pay/**', glob], './server/db/'), glob);
  }
  assert.ok(areaHolds(['server'], 'server/db/**'));
  for (const [glob, path] of [['server/auth*', 'server'], ['server/db/a.ts', 'server/db'], ['server/d', 'server/db'], ['server/*.ts', 'server/db'], ['./', 'server']] as const) {
    assert.ok(!areaHolds([glob], path), `${glob} ${path}`);
  }
});

test('an area typed with a folder holds the found file in it, so the found areas are there already', async (t) => {
  const s = setup(); t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = s.app.engine;
  const machine = joinMachine(s.db);
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machine.machine_id);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine.machine_id);
  const id = (await s.call('POST', '/api/projects', { name: 'Recipes', repo_url: 'https://example.com/me/recipes.git' })).json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${id}/read`)).status, 200);
  const job = claimWork(ctx, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  finishWork(ctx, machine.machine_id, job.id, { result: { outcome: 'ok', answer: {
    tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'This week.',
    checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: ['server/db/schema.ts'],
  } } });
  assert.equal((await s.call('POST', `/api/projects/${id}/areas`, { name: 'data', globs: ['server/db'] })).status, 201);
  const r = await s.call('POST', `/api/projects/${id}/read/areas`);
  assert.deepEqual(r.json, { changeId: null, note: words('found_areas_there') });
  assert.equal((await s.call('GET', `/api/projects/${id}/areas`)).json.areas.length, 1);
});
