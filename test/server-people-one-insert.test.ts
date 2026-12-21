// A person row is inserted in one function (insertPerson in server/engine/team.ts); the people route and a preset's people use it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { addPersonFromTemplate, insertPerson } from '../server/engine/team.ts';
import type { PersonRow } from '../server/engine/team.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { setup } from './helpers/server.ts';

const SERVER = join(import.meta.dirname, '..', 'server');
const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n)) : [join(dir, n)]));

async function twoProjects(t: { after: (f: () => void) => void }) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const a = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  const b = await s.call('POST', '/api/projects', { name: 'Other', repo_url: 'https://github.com/example/other.git' });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  return { s, a: a.json.id as string, b: b.json.id as string };
}

const rowOf = (db: any, id: string) => db.prepare('SELECT * FROM people WHERE id=?').get(id) as Record<string, unknown>;

test('every INSERT INTO people under server/ is in team.ts (once) or the Undo restore of routes/people.ts (once)', () => {
  const found: Record<string, number> = {};
  for (const f of filesUnder(SERVER).filter((p) => p.endsWith('.ts'))) {
    const n = (readFileSync(f, 'utf8').match(/INSERT\s+INTO\s+people\b/gi) ?? []).length;
    if (n) found[relative(SERVER, f)] = n;
  }
  assert.deepEqual(found, { [join('engine', 'team.ts')]: 1, [join('routes', 'people.ts')]: 1 });
});

test('insertPerson called twice appends: the second sort is the first plus one, the ids differ and belong to the project', async (t) => {
  const { s, a } = await twoProjects(t);
  const row: PersonRow = {
    template: 'engineer', name: 'One', job_line: 'j', instructions: 'i', may: 'code', runs: 'always', runs_arg: null, working: 1,
    model_tier: 'standard', provider_id: null, model_id: null, effort: 'medium', spend_share: 10, count: 1,
  };
  const first = insertPerson(s.db, a, row);
  const second = insertPerson(s.db, a, { ...row, name: 'Two' });
  assert.notEqual(first, second);
  const r1 = rowOf(s.db, first);
  const r2 = rowOf(s.db, second);
  assert.equal(r1.project_id, a);
  assert.equal(r2.project_id, a);
  assert.equal(r2.sort, (r1.sort as number) + 1);
  assert.equal(r2.name, 'Two');
});

test('a person added by the route and one made from the same template store the same values where both fill them alike', async (t) => {
  const { s, a, b } = await twoProjects(t);
  const posted = await s.call('POST', `/api/projects/${a}/people`, { template: 'engineer', name: 'Ada', job_line: 'Build.', instructions: 'Do it.', may: 'code', runs: 'always' });
  assert.equal(posted.status, 201);
  const viaRoute = rowOf(s.db, posted.json.id);
  const viaTemplate = rowOf(s.db, addPersonFromTemplate(s.db, b, 'engineer')!);
  // Not compared, on purpose: id, project_id, sort and name differ by construction. may, runs, runs_arg, spend_share, job_line
  // and instructions are left out because the route stores what it is sent (the web form fills the template's values itself
  // with personFromTemplate before posting), while a preset's person takes the template's values.
  for (const col of ['template', 'working', 'model_tier', 'provider_id', 'model_id', 'effort', 'count']) {
    assert.equal(viaRoute[col], viaTemplate[col], col);
  }
  assert.equal(viaRoute.name, 'Ada');
});

test('addPersonFromTemplate for an unknown template adds nobody and answers null', async (t) => {
  const { s, a } = await twoProjects(t);
  assert.equal(addPersonFromTemplate(s.db, a, 'no-such-template'), null);
  assert.equal((s.db.prepare('SELECT count(*) AS n FROM people WHERE project_id=?').get(a) as { n: number }).n, 0);
});
