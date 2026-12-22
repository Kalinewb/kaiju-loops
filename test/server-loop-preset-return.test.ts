// A preset with no engineers, then another one: the resting Engineer comes back with the new preset's number, and
// "Engineers at most" follows. A count the owner changed stays theirs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { setup } from './helpers/server.ts';

type T = { after: (f: () => void) => void };

async function project(t: T, { finished = true } = {}) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  const finish = async () => assert.equal((await s.call('POST', `/api/projects/${id}/finish`)).status, 200);
  if (finished) await finish();
  const people = async () => (await s.call('GET', `/api/projects/${id}/people`)).json.people as any[];
  const view = async () => (await s.call('GET', `/api/loops/${id}/settings`)).json;
  const change = async (body: Record<string, unknown>) => {
    const r = await s.call('PATCH', `/api/loops/${id}/settings`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const choose = (preset: string) => change({ preset_id: preset });
  const edit = async (personId: string, body: Record<string, unknown>) => assert.equal((await s.call('PATCH', `/api/people/${personId}`, body)).status, 200);
  const undo = async (r: { headers: Headers }) => {
    const back = await s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
    assert.equal(back.status, 200, JSON.stringify(back.json));
    return back;
  };
  const engineer = async () => {
    const all = (await people()).filter((p) => p.template === 'engineer');
    assert.equal(all.length, 1);
    return all[0];
  };
  /** The Engineer's id, whether they work, their count, and "Engineers at most". */
  const state = async () => {
    const e = await engineer();
    return [e.id, e.working, e.count, (await view()).values.engineers_max];
  };
  return { s, id, finish, people, view, change, choose, edit, undo, engineer, state };
}

test('Product team, Audit only, Release push: the same Engineer works with 6, and Engineers at most is 6', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  await p.choose('audit-only');
  assert.deepEqual(await p.state(), [id, false, 3, 3]);
  await p.choose('release-push');
  assert.deepEqual(await p.state(), [id, true, 6, 6]);
});

test('one Undo of the last step gives 3 resting and 3, and Undo of that Undo gives 6 and 6', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  await p.choose('audit-only');
  const undone = await p.undo(await p.choose('release-push'));
  assert.deepEqual(await p.state(), [id, false, 3, 3]);
  await p.undo(undone);
  assert.deepEqual(await p.state(), [id, true, 6, 6]);
});

test('an engineer count the owner set before Audit only, or while resting, is kept', async (t) => {
  const before = await project(t);
  const first = await before.engineer();
  await before.edit(first.id, { count: 5 });
  await before.choose('audit-only');
  await before.choose('release-push');
  assert.deepEqual(await before.state(), [first.id, true, 5, 5]);

  const resting = await project(t);
  const second = await resting.engineer();
  await resting.choose('audit-only');
  await resting.edit(second.id, { count: 4 });
  await resting.choose('release-push');
  assert.deepEqual(await resting.state(), [second.id, true, 4, 4]);
});

test('an engineer the owner turned off by hand keeps their count when a preset brings them back', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  await p.edit(id, { working: false });
  await p.choose('audit-only');
  await p.choose('release-push');
  assert.deepEqual(await p.state(), [id, true, 3, 3]);
});

test('Release push, Audit only, Product team: the count is 3 and Engineers at most stays 6', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  await p.choose('release-push');
  await p.choose('audit-only');
  await p.choose('product-team');
  assert.deepEqual(await p.state(), [id, true, 3, 6]);
});

test('a number of engineers sent with the preset is kept', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  await p.choose('audit-only');
  await p.change({ preset_id: 'release-push', engineers_max: 2 });
  assert.deepEqual(await p.state(), [id, true, 6, 2]);
});

test('after Audit only was undone and chosen again, the Engineer still comes back with 6', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  await p.undo(await p.choose('audit-only'));
  await p.choose('audit-only');
  await p.choose('release-push');
  assert.deepEqual(await p.state(), [id, true, 6, 6]);
});

test('Release push, Undo, Release push again: the same Engineer works with 6, and Engineers at most is 6', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  await p.choose('audit-only');
  await p.undo(await p.choose('release-push'));
  await p.choose('release-push');
  assert.deepEqual(await p.state(), [id, true, 6, 6]);
});

test('an Audit only made again by Undo of its Undo still counts, also after other changes in between', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  const undone = await p.undo(await p.choose('audit-only'));
  await p.choose('release-push');
  await p.choose('product-team');
  await p.undo(undone);
  assert.deepEqual(await p.state(), [id, false, 3, 3]);
  await p.choose('release-push');
  assert.deepEqual(await p.state(), [id, true, 6, 6]);
});

test('an Audit only undone, made again and undone again leaves nothing behind', async (t) => {
  const p = await project(t);
  const { id } = await p.engineer();
  await p.undo(await p.undo(await p.undo(await p.choose('audit-only'))));
  assert.deepEqual(await p.state(), [id, true, 3, 3]);
  // The owner turns the Engineer off by hand: no standing change put them to rest, so their count is theirs.
  await p.edit(id, { working: false });
  await p.choose('audit-only');
  await p.choose('release-push');
  assert.deepEqual(await p.state(), [id, true, 3, 3]);
});

const DAMAGED = JSON.stringify([
  { template: 'engineer', count: 1.5 }, { template: 'wizard', count: 1 }, null,
  { template: 'engineer', count: 2 }, { template: 'lead', count: 1 },
]);

function addPreset(p: Awaited<ReturnType<typeof project>>, id: string, people: string) {
  p.s.db.prepare('INSERT INTO presets (id, name, people) VALUES (?, ?, ?)').run(id, id, people);
}
const card = async (p: Awaited<ReturnType<typeof project>>, id: string) =>
  (await p.view()).choices.presets.find((o: { value: string }) => o.value === id).help as string | undefined;
const working = async (p: Awaited<ReturnType<typeof project>>) =>
  (await p.people()).filter((x) => x.working).map((x) => `${x.template} x${x.count}`).sort();

test('a damaged list shows on the card exactly the people the change and a finished setup give', async (t) => {
  for (const finished of [true, false]) {
    const p = await project(t, { finished });
    addPreset(p, 'damaged', DAMAGED);
    assert.equal(await card(p, 'damaged'), 'People: 2 engineers, Lead.');
    await p.choose('damaged');
    if (!finished) await p.finish();
    assert.deepEqual(await working(p), ['engineer x2', 'lead x1'], `finished before: ${finished}`);
  }
});

test('a list that is not a list gives nobody and no error, also when a setup is finished with it', async (t) => {
  const p = await project(t, { finished: false });
  addPreset(p, 'unreadable', '{}');
  assert.equal(await card(p, 'unreadable'), undefined);
  await p.choose('unreadable');
  await p.finish();
  assert.deepEqual(await p.people(), []);
});
