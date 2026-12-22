// The list of the owner's own presets reads a stored team as choosing it does: what cannot be a person is left out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { setup } from './helpers/server.ts';

type T = { after: (f: () => void) => void };

const DAMAGED = JSON.stringify([
  { template: 'engineer', count: 3 }, { template: 'qa-tester', count: 1.5 }, { template: 'nobody', count: 2 },
  null, { template: 'lead', count: 0 },
]);

async function start(t: T) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${id}/finish`)).status, 200);
  const store = (preset: string, people: string) =>
    s.db.prepare("INSERT INTO presets (id, name, line, people, defaults, builtin) VALUES (?, ?, '', ?, '{}', 0)").run(preset, preset, people);
  const listed = async () => {
    const r = await s.call('GET', '/api/presets');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json.presets as { name: string; people: string }[]).map((p) => [p.name, p.people]);
  };
  return { s, id, store, listed };
}

test('a damaged list shows only the people that can be read', async (t) => {
  const p = await start(t);
  p.store('damaged', DAMAGED);
  assert.deepEqual(await p.listed(), [['damaged', '3 engineers']]);
});

test('a value that is not a list, and an empty list, show nothing and hide no other preset', async (t) => {
  const p = await start(t);
  const values = ['{}', 'null', '7', '"engineer"', '[]'];
  values.forEach((v, i) => p.store(`odd-${i}`, v));
  p.store('whole', JSON.stringify([{ template: 'lead', count: 1 }]));
  assert.deepEqual(await p.listed(), [...values.map((_, i) => [`odd-${i}`, '']), ['whole', 'Lead']]);
});

test('the list, the card on the Loop page and choosing the preset agree', async (t) => {
  const p = await start(t);
  p.store('damaged', DAMAGED);
  const [[, people]] = await p.listed();
  const card = (await p.s.call('GET', `/api/loops/${p.id}/settings`)).json.choices.presets.find((o: { value: string }) => o.value === 'damaged');
  assert.equal(card.help, `People: ${people}.`);
  const chosen = await p.s.call('PATCH', `/api/loops/${p.id}/settings`, { preset_id: 'damaged' });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.json));
  const all = (await p.s.call('GET', `/api/projects/${p.id}/people`)).json.people as { template: string; count: number; working: boolean }[];
  assert.deepEqual(all.filter((x) => x.working).map((x) => [x.template, x.count]), [['engineer', 3]]);
});

test('a preset saved through the route shows its people as before', async (t) => {
  const p = await start(t);
  p.s.db.prepare("UPDATE people SET working=0 WHERE project_id=? AND template NOT IN ('lead', 'engineer')").run(p.id);
  p.s.db.prepare("UPDATE people SET count=2 WHERE project_id=? AND template='engineer'").run(p.id);
  assert.equal((await p.s.call('POST', `/api/projects/${p.id}/presets`, { name: 'Mine' })).status, 201);
  assert.deepEqual(await p.listed(), [['Mine', 'Lead, 2 engineers']]);
});
