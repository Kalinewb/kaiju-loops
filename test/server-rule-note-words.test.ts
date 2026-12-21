// The 'Who gets what' routes word every note from shared/words.ts: the same code, the same two wordings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RULE_NOTE_CODES, words } from '../shared/words.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

test('every rule note has a technical and a plain wording, and the plain one holds no id, command, path or model name', () => {
  assert.deepEqual([...RULE_NOTE_CODES], ['rule_added', 'rule_same', 'rule_changed', 'rule_at_place', 'rule_moved', 'rule_removed']);
  for (const code of RULE_NOTE_CODES) {
    const w = words(code, { id: 'abc-123', n: 3, place: 2 });
    assert.equal(w.code, code);
    assert.ok(w.tech.trim().length > 0, `${code} tech`);
    assert.ok(w.plain.trim().length > 0, `${code} plain`);
    assert.doesNotMatch(w.plain, /abc-123|[0-9a-f]{8}-|npm |git |\/[a-z]+\/|\.ts\b|sonnet|opus|haiku|claude|gpt/i, `${code} plain`);
  }
});

test('add, change, move, move to the same place, change nothing and remove answer with the words from words()', async (t) => {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare('INSERT INTO people (id, project_id, template, name) VALUES (?,?,?,?)').run('e1', 'p1', 'engineer', 'Engineer 1');
  await s.login();
  const body = (label: string) => ({ match: { area: label }, personId: 'e1', labelTech: `${label} tech`, labelPlain: `${label} plain` });
  const same = (note: any, code: string, params: Record<string, string | number>) => assert.deepEqual(note, words(code, params));

  const a = await s.call('POST', '/api/projects/p1/rules', body('a'));
  assert.equal(a.status, 201);
  same(a.json.note, 'rule_added', { id: a.json.id, n: 1 });
  const b = await s.call('POST', '/api/projects/p1/rules', body('b'));
  same(b.json.note, 'rule_added', { id: b.json.id, n: 2 });

  const changed = await s.call('PATCH', `/api/rules/${a.json.id}`, { labelPlain: 'new' });
  same(changed.json.note, 'rule_changed', { id: a.json.id });
  const unchanged = await s.call('PATCH', `/api/rules/${a.json.id}`, { labelPlain: 'new' });
  same(unchanged.json.note, 'rule_same', { id: a.json.id });

  const moved = await s.call('POST', `/api/rules/${a.json.id}/move`, { to: 2 });
  same(moved.json.note, 'rule_moved', { id: a.json.id, place: 2 });
  const stay = await s.call('POST', `/api/rules/${a.json.id}/move`, { to: 2 });
  same(stay.json.note, 'rule_at_place', { id: a.json.id, place: 2 });

  const removed = await s.call('DELETE', `/api/rules/${a.json.id}`);
  same(removed.json.note, 'rule_removed', { id: a.json.id });
});
