import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';
import { joinMachine } from './helpers/engine.ts';
import { MACHINE_REFUSAL_CODES, words } from '../shared/words.ts';

const stored = (s: ReturnType<typeof setup>, id: string) =>
  s.db.prepare('SELECT name, engineer_slots, test_slots FROM machines WHERE id=?').get(id) as { name: string; engineer_slots: number; test_slots: number };
const lines = (s: ReturnType<typeof setup>) => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;

test('a rename answers the new name and an X-Change-Id, and the list shows it', async (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db, 'Laptop');
  await s.login();
  const r = await s.call('PATCH', `/api/machines/${m.machine_id}`, { name: '  Studio  ' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { id: m.machine_id, name: 'Studio', engineerSlots: 1, testSlots: 1 });
  assert.ok(r.headers.get('x-change-id'));
  const list = await s.call('GET', '/api/machines');
  assert.deepEqual(list.json.machines.map((x: any) => x.name), ['Studio']);
});

test('slots change and are stored; Undo puts name and slots back and Undo of that redoes them', async (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db, 'Laptop');
  await s.login();
  const r = await s.call('PATCH', `/api/machines/${m.machine_id}`, { name: 'Studio', engineer_slots: 3, test_slots: 0 });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { id: m.machine_id, name: 'Studio', engineerSlots: 3, testSlots: 0 });
  assert.deepEqual({ ...stored(s, m.machine_id) }, { name: 'Studio', engineer_slots: 3, test_slots: 0 });
  const id = r.headers.get('x-change-id');
  const undo = await s.call('POST', `/api/undo/${id}`);
  assert.equal(undo.status, 200);
  assert.deepEqual({ ...stored(s, m.machine_id) }, { name: 'Laptop', engineer_slots: 1, test_slots: 1 });
  const redo = await s.call('POST', `/api/undo/${undo.json.changeId}`);
  assert.equal(redo.status, 200);
  assert.deepEqual({ ...stored(s, m.machine_id) }, { name: 'Studio', engineer_slots: 3, test_slots: 0 });
});

test('Undo of a change on a machine that is gone is refused and nothing comes back', async (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db, 'Laptop');
  await s.login();
  const r = await s.call('PATCH', `/api/machines/${m.machine_id}`, { name: 'Studio' });
  s.db.prepare('DELETE FROM machines WHERE id=?').run(m.machine_id);
  const undo = await s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  assert.equal(undo.status, 409);
  assert.equal(undo.json.code, 'undo_changed_since');
  assert.equal(s.db.prepare('SELECT 1 FROM machines WHERE id=?').get(m.machine_id), undefined);
});

test('the same values again change nothing and leave no line', async (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db, 'Laptop');
  await s.login();
  const r = await s.call('PATCH', `/api/machines/${m.machine_id}`, { name: 'Laptop', engineer_slots: 1, test_slots: 1 });
  assert.equal(r.status, 200);
  assert.equal(r.json.name, 'Laptop');
  assert.equal(r.headers.get('x-change-id'), null);
  assert.equal(lines(s), 0);
});

test('refusals answer the stated status and code, in both wordings, and change nothing', async (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db, 'Laptop');
  await s.login();
  const cases: [string, unknown, number, string][] = [
    ['empty name', { name: '   ' }, 400, 'machine_name_empty'],
    ['name not text', { name: 5 }, 400, 'machine_name_empty'],
    ['long name', { name: 'x'.repeat(61) }, 400, 'machine_name_long'],
    ['slots 17', { engineer_slots: 17 }, 400, 'machine_slots_invalid'],
    ['slots -1', { test_slots: -1 }, 400, 'machine_test_slots_invalid'],
    ['slots 1.5', { engineer_slots: 1.5 }, 400, 'machine_slots_invalid'],
    ['slots as text', { test_slots: '2' }, 400, 'machine_test_slots_invalid'],
    ['empty body', {}, 400, 'machine_change_empty'],
  ];
  for (const [label, body, status, code] of cases) {
    const r = await s.call('PATCH', `/api/machines/${m.machine_id}`, body);
    assert.equal(r.status, status, label);
    assert.equal(r.json.code, code, label);
    const w = words(code as any);
    assert.equal(r.json.error, w.plain, label);
    assert.equal(r.json.tech, w.tech, label);
    assert.match(w.plain, /Nothing was changed\.$/);
    assert.deepEqual({ ...stored(s, m.machine_id) }, { name: 'Laptop', engineer_slots: 1, test_slots: 1 }, label);
  }
  const gone = await s.call('PATCH', '/api/machines/nope', { name: 'X' });
  assert.equal(gone.status, 404);
  assert.equal(gone.json.code, 'refusal_machine_gone');
  assert.equal(lines(s), 0);
  assert.deepEqual([...MACHINE_REFUSAL_CODES].sort(), ['machine_change_empty', 'machine_name_empty', 'machine_name_long', 'machine_slots_invalid', 'machine_test_slots_invalid', 'refusal_machine_gone']);
  for (const code of MACHINE_REFUSAL_CODES) assert.match(words(code).plain, /Nothing was changed\.$/);
});

test('an operate token may patch, a read token is refused, no login is 401', async (t) => {
  const s = setup(); t.after(s.close);
  const m = joinMachine(s.db, 'Laptop');
  const read = await s.makeToken('read'), operate = await s.makeToken('operate');
  const path = `/api/machines/${m.machine_id}`;
  assert.equal((await s.raw(path, { method: 'PATCH', body: { name: 'A' } })).status, 401);
  assert.equal((await s.withToken(read, 'PATCH', path, { name: 'A' })).status, 403);
  assert.equal(stored(s, m.machine_id).name, 'Laptop');
  assert.equal((await s.withToken(operate, 'PATCH', path, { name: 'A' })).status, 200);
  assert.equal(stored(s, m.machine_id).name, 'A');
});
