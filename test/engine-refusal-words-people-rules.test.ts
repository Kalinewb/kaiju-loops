// The refusals of the people and 'Who gets what' routes carry a code, a technical and a plain wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PEOPLE_RULES_REFUSAL_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  return s;
}

function refused(r: { status: number; json: any }, status: number, code: (typeof PEOPLE_RULES_REFUSAL_CODES)[number]) {
  assert.equal(r.status, status);
  assert.equal(r.json.error, words(code).plain);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, words(code).tech);
}

test('an unknown project is refused on both route families', async (t) => {
  const s = await server(t);
  refused(await s.call('GET', '/api/projects/nope/people'), 404, 'refusal_project_gone');
  refused(await s.call('GET', '/api/projects/nope/rules'), 404, 'refusal_project_gone');
});

test('an unknown person and an unknown rule are refused', async (t) => {
  const s = await server(t);
  refused(await s.call('PATCH', '/api/people/missing', { name: 'X' }), 404, 'refusal_person_gone');
  refused(await s.call('PATCH', '/api/rules/missing', { tier: 'small' }), 404, 'refusal_rule_gone');
});

test('taking away a person who has a task is refused', async (t) => {
  const s = await server(t);
  const added = await s.call('POST', '/api/projects/p1/people', { name: 'Ada', job_line: 'Builds things', template: 'engineer' });
  assert.equal(added.status < 300, true);
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, assignee_person_id, created_at, updated_at) VALUES ('N-1','p1',1,'T','ready',1,'[\"x\"]',?,1,1)").run(added.json.id);
  refused(await s.call('POST', `/api/undo/${added.headers.get('x-change-id')}`), 409, 'refusal_person_in_use');
});

test('every code in the list has both wordings', () => {
  for (const code of PEOPLE_RULES_REFUSAL_CODES) {
    const w = words(code);
    assert.ok(w.tech.length > 0, code);
    assert.ok(w.plain.length > 0 && w.plain !== words('nope_not_a_code').plain, code);
  }
});
