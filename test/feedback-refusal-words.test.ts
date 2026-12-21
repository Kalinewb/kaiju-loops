// The eleven refusals of the idea and feedback routes, through the real routes: each has a status, a code, a technical
// and a plain wording, and a refused request stores nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { FEEDBACK_REFUSAL_CODES, words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const rows = (db: DatabaseSync) => ['ideas', 'feedback', 'lessons', 'changes'].map((t) => db.prepare(`SELECT * FROM ${t}`).all().length);

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  return s;
}

const cases: [(typeof FEEDBACK_REFUSAL_CODES)[number], string, unknown, WordParams?][] = [
  ['feedback_no_idea', '/api/ideas', { text: '   ' }],
  ['feedback_idea_too_long', '/api/ideas', { text: 'x'.repeat(4001) }, { max: 4000 }],
  ['feedback_project_gone', '/api/ideas', { text: 'An idea', project: 'gone' }],
  ['feedback_no_verdict', '/api/feedback', { verdict: 'fine', about: { kind: 'last' } }],
  ['feedback_no_about', '/api/feedback', { verdict: 'good' }],
  ['feedback_no_task', '/api/feedback', { verdict: 'good', about: { kind: 'task', id: 'nope' } }],
  ['feedback_no_task_picked', '/api/feedback', { verdict: 'good', about: { kind: 'task' } }],
  ['feedback_no_pick', '/api/feedback', { verdict: 'bad', about: { kind: 'screen', name: '  ' } }],
  ['feedback_name_too_long', '/api/feedback', { verdict: 'bad', about: { kind: 'screen', name: 'n'.repeat(201) } }],
  ['feedback_note_not_text', '/api/feedback', { verdict: 'good', about: { kind: 'last' }, note: 5 }],
  ['feedback_note_too_long', '/api/feedback', { verdict: 'good', about: { kind: 'last' }, note: 'y'.repeat(1001) }, { max: 1000 }],
];

for (const [code, path, body, params] of cases) {
  test(`${code} is refused with its code, both wordings, and nothing is stored`, async (t) => {
    const s = await server(t);
    const before = rows(s.db);
    const r = await s.call('POST', path, body);
    const w = words(code, params);
    assert.equal(r.status, 400);
    assert.equal(r.json.code, code);
    assert.equal(r.json.tech, w.tech);
    assert.equal(r.json.error, w.plain);
    assert.match(w.plain, /Nothing was saved\.$/);
    assert.deepEqual(rows(s.db), before);
  });
}

test('FEEDBACK_REFUSAL_CODES lists exactly the eleven, each tested above', () => {
  assert.deepEqual([...FEEDBACK_REFUSAL_CODES].sort(), cases.map((c) => c[0]).sort());
  assert.equal(FEEDBACK_REFUSAL_CODES.length, 11);
});
