import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';
import { joinMachine } from './helpers/engine.ts';

const list = async (s: ReturnType<typeof setup>) => (await s.call('GET', '/api/machines')).json.machines[0];

test('the list says how many tasks and test runs a machine takes at once, zero kept, and follows PATCH and Undo', async (t) => {
  const s = setup(); t.after(s.close);
  const j = joinMachine(s.db, 'Studio');
  await s.login();
  const stored = s.db.prepare('SELECT engineer_slots AS e, test_slots AS t FROM machines WHERE id=?').get(j.machine_id) as { e: number; t: number };
  let m = await list(s);
  assert.equal(m.engineerSlots, stored.e); assert.equal(m.testSlots, stored.t);

  s.db.prepare('UPDATE machines SET engineer_slots=3, test_slots=0').run();
  m = await list(s);
  assert.equal(m.engineerSlots, 3); assert.equal(m.testSlots, 0);

  const p = await s.call('PATCH', `/api/machines/${j.machine_id}`, { engineer_slots: 4 });
  assert.equal(p.status, 200);
  assert.equal((await list(s)).engineerSlots, 4);
  const undo = await s.call('POST', `/api/undo/${p.headers.get('x-change-id')}`);
  assert.equal(undo.status, 200);
  m = await list(s);
  assert.equal(m.engineerSlots, 3); assert.equal(m.testSlots, 0);

  const text = JSON.stringify((await s.call('GET', '/api/machines')).json);
  assert.doesNotMatch(text, /vmr_|vmj_|hash|token/i);
  assert.ok(!text.includes(j.token));
});
