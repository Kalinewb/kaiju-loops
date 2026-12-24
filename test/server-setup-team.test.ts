// The team and the reason for the stage that "Reading the project" suggests: checked, asked for, and used through the app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { buildReadPrompt, readSetupSuggestions } from '../server/engine/roles/setup.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { BUILTIN_PRESETS } from '../shared/presets.ts';
import type { JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const OLD = {
  tools: 'TypeScript with Node.', how_to_test: 'With the test script.', release: 'By hand.', activity: 'Worked on this week.',
  checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'maintained', sensitive_areas: ['server/auth.ts'],
};
const ANSWER = { ...OLD, stage_why: 'It is deployed, and you are its only user.', preset: 'library' };

test('a good reason and team are returned, and an older answer without them is still good', () => {
  const r = readSetupSuggestions({ ...ANSWER, stage_why: `  ${ANSWER.stage_why} ` });
  assert.ok(r.ok);
  assert.equal(r.stage_why, ANSWER.stage_why);
  assert.equal(r.preset, 'library');
  assert.ok(readSetupSuggestions({ ...ANSWER, stage_why: 'x'.repeat(200) }).ok);
  const old = readSetupSuggestions(OLD);
  assert.ok(old.ok);
  assert.ok(!('stage_why' in old) && !('preset' in old));
  for (const half of [{ ...OLD, stage_why: 'Young.' }, { ...OLD, preset: 'library' }, { ...ANSWER, more: 1 }]) {
    const h = readSetupSuggestions(half);
    assert.ok(!h.ok && h.code === 'read_unreadable');
  }
});

test('a bad reason or team is refused without repeating what the model wrote', () => {
  const bad = [
    [{ preset: 'zebra-team' }, 'read_team'], [{ preset: 7 }, 'read_team'],
    [{ stage_why: 7 }, 'read_text'], [{ stage_why: 'zebra\nsecond' }, 'read_text'], [{ stage_why: 'z'.repeat(201) }, 'read_text'],
  ] as const;
  for (const [over, code] of bad) {
    const r = readSetupSuggestions({ ...ANSWER, ...over });
    assert.ok(!r.ok);
    assert.equal(r.code, code);
    assert.equal(r.why, words(code).plain);
    assert.doesNotMatch(r.why, /zebra|zzz/);
  }
});

test('the prompt names every built-in team', () => {
  const p = buildReadPrompt({ name: 'recipes' });
  for (const t of BUILTIN_PRESETS) assert.ok(p.includes(`${t.id}: ${t.name}. ${t.line}`), t.id);
});

/** A logged-in owner with the built-in teams, and a draft project whose code has been read. */
async function read(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const added = await s.call('POST', '/api/projects', { repo_url: '/srv/recipes', name: 'Recipes' });
  const id = added.json.id as string;
  const project = () => JSON.stringify(['projects', 'loops', 'people', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`)));
  const before = project();
  assert.equal((await s.call('POST', `/api/projects/${id}/read`)).status, 200);
  const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  finishWork(ctx, machineId, job.id, { result: { outcome: 'ok', answer: ANSWER } as JobResult });
  const found = (await s.call('GET', `/api/projects/${id}/read`)).json.found;
  assert.equal(project(), before, 'a reading changes nothing in the project');
  const finish = async () => {
    const r = await s.call('POST', `/api/projects/${id}/finish`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const team = all<{ template: string; count: number }>(s.db, "SELECT template, count FROM people WHERE project_id=? AND name<>'Maintainer' ORDER BY sort, rowid", id);
    return { team: team.map((p) => ({ ...p })), preset: one<{ preset_id: string }>(s.db, 'SELECT preset_id FROM loops WHERE id=?', id).preset_id };
  };
  const use = async () => {
    const r = await s.call('PATCH', `/api/loops/${id}/settings`, { preset_id: found.preset });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.headers.get('x-change-id')!;
  };
  return { s, found, finish, use };
}
const peopleOf = (id: string) => BUILTIN_PRESETS.find((p) => p.id === id)!.people;

test('after the suggested team is used, Finish gives exactly its people', async (t) => {
  const w = await read(t);
  assert.equal(w.found.preset, 'library');
  assert.equal(w.found.stage_why, ANSWER.stage_why);
  await w.use();
  assert.deepEqual(await w.finish(), { preset: 'library', team: peopleOf('library') });
});

test('after Undo, Finish gives the usual team', async (t) => {
  const w = await read(t);
  const change = await w.use();
  assert.equal((await w.s.call('POST', `/api/undo/${change}`, {})).status, 200);
  assert.deepEqual(await w.finish(), { preset: 'product-team', team: peopleOf('product-team') });
});
