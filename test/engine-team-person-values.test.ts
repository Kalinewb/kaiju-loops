// A person made from a template is stored with the template's own values (personFromTemplate), so the Add a person
// form and a preset's people cannot drift apart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openData } from '../server/db.ts';
import { addPeopleOfPreset, addPersonFromTemplate, teamIsUntouched } from '../server/engine/team.ts';
import { BUILTIN_PRESETS, PERSON_TEMPLATES, personFromTemplate } from '../shared/presets.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';

function fresh(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-test-'));
  const db = openData(dir, () => {}, 'test-fingerprint');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  seedPresets(db);
  const { projectId } = seedProject(db, joinMachine(db).machine_id);
  return { db, projectId };
}

const rowsOf = (db: any, projectId: string) => db.prepare('SELECT * FROM people WHERE project_id=? ORDER BY sort').all(projectId) as any[];

test('every template is stored with the values personFromTemplate gives', (t) => {
  const { db, projectId } = fresh(t);
  for (const id of Object.keys(PERSON_TEMPLATES)) {
    const want = personFromTemplate(id);
    const asked = id.length % 3 + 1;
    assert.ok(addPersonFromTemplate(db, projectId, id, asked));
    const row = rowsOf(db, projectId).at(-1);
    assert.equal(row.template, id);
    for (const k of ['name', 'job_line', 'instructions', 'may', 'runs', 'model_tier', 'effort', 'spend_share']) assert.equal(row[k], want[k], `${id}.${k}`);
    assert.equal(row.runs_arg, want.runs_arg === undefined ? null : want.runs_arg, `${id}.runs_arg`);
    assert.equal(row.working, 1);
    assert.equal(row.count, asked);
    assert.equal(row.provider_id, null);
    assert.equal(row.model_id, null);
  }
});

test('the count is 1 when none is asked for, and an unknown template adds nobody', (t) => {
  const { db, projectId } = fresh(t);
  assert.ok(addPersonFromTemplate(db, projectId, 'engineer'));
  assert.equal(rowsOf(db, projectId)[0].count, 1);
  assert.equal(addPersonFromTemplate(db, projectId, 'no-such-template'), null);
  assert.equal(rowsOf(db, projectId).length, 1);
});

test('a project given a built-in preset\'s people has an untouched team', (t) => {
  for (const preset of BUILTIN_PRESETS) {
    const { db, projectId } = fresh(t);
    db.prepare('UPDATE loops SET preset_id=? WHERE project_id=?').run(preset.id, projectId);
    assert.equal(addPeopleOfPreset(db, projectId, preset.id), preset.people.length);
    assert.equal(teamIsUntouched(db, projectId), true, preset.id);
  }
});
