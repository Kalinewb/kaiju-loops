// "Use these areas" pressed again after another reading (server/engine/found-areas.ts), and taking back a new project
// after the button was used (areasAreUntouched in server/engine/areas-default.ts).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { DEFAULT_AREAS } from '../server/engine/areas-default.ts';
import { finishWork } from '../server/engine/report.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const FIRST = ['server/auth.ts', 'deploy/keys/**'];
const SECOND = [...FIRST, 'server/pay.ts'];

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = s.app.engine;
  const machine = joinMachine(s.db);
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machine.machine_id);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine.machine_id);
  const project = async (repo: string) => {
    const made = await s.call('POST', '/api/projects', { name: repo, repo_url: `https://example.com/me/${repo}.git` });
    assert.equal(made.status, 201);
    const id = made.json.id as string;
    const read = async (sensitive_areas: string[]) => {
      assert.equal((await s.call('POST', `/api/projects/${id}/read`)).status, 200);
      const job = claimWork(ctx, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
      finishWork(ctx, machine.machine_id, job.id, { result: { outcome: 'ok', answer: {
        tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'This week.',
        checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas,
      } } });
    };
    const use = () => s.call('POST', `/api/projects/${id}/read/areas`);
    const areas = async () => (await s.call('GET', `/api/projects/${id}/areas`)).json.areas as { id: string; name: string; globs: string[] }[];
    const found = async () => (await areas()).find((a) => a.name === 'found in the code')!;
    return { id, made: made.headers.get('x-change-id')!, read, use, areas, found };
  };
  const undo = (change: string) => s.call('POST', `/api/undo/${change}`);
  const stored = () => JSON.stringify(['sensitive_areas', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`)));
  return { s, project, undo, stored, ...await project('recipes') };
}

/** One press, then a reading with one more file and a second press. */
async function twice(w: Awaited<ReturnType<typeof world>>) {
  await w.read(FIRST);
  const one = await w.use();
  await w.read(SECOND);
  const two = await w.use();
  assert.equal(two.status, 200, JSON.stringify(two.json));
  return { one, two };
}

test('a second press adds the new file to the same area, as one undo line', async (t) => {
  const w = await world(t);
  await w.read(FIRST);
  await w.use();
  const id = (await w.found()).id;
  await w.read(SECOND);
  const lines = () => all(w.s.db, 'SELECT * FROM changes').length;
  const before = lines();
  const r = await w.use();
  assert.deepEqual(r.json.note, words('found_areas_more'));
  assert.equal(r.json.note.plain, 'Added. The new files now get extra care too.');
  assert.equal(r.json.changeId, r.headers.get('x-change-id'));
  assert.equal(lines(), before + 1);
  assert.equal((await w.areas()).length, DEFAULT_AREAS.length + 1);
  assert.deepEqual(await w.found(), { id, name: 'found in the code', globs: SECOND });
  assert.equal((await w.use()).json.note.code, 'found_areas_there');
});

test("Undo of the second press leaves the first press's paths, and Undo of that brings the new ones back", async (t) => {
  const w = await world(t);
  const { two } = await twice(w);
  const undone = await w.undo(two.json.changeId);
  assert.equal(undone.status, 200);
  assert.deepEqual((await w.found()).globs, FIRST);
  assert.equal((await w.undo(undone.headers.get('x-change-id') ?? undone.json.changeId)).status, 200);
  assert.deepEqual((await w.found()).globs, SECOND);
});

test('more than twenty paths change nothing and say so in both wordings', async (t) => {
  const w = await world(t);
  const paths = Array.from({ length: 20 }, (_, i) => `part${i}/`);
  await w.read(paths);
  await w.use();
  await w.read(['other.ts']);
  const before = w.stored();
  const r = await w.use();
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { changeId: null, note: words('found_areas_full') });
  assert.equal(r.json.note.plain, 'The area for these files is full, so nothing was added. Add the new files as another area under Sensitive areas on the Checks and approvals page.');
  assert.notEqual(r.json.note.tech, r.json.note.plain);
  assert.equal(r.headers.get('x-change-id'), null);
  assert.equal(w.stored(), before);
});

for (const presses of [1, 2]) {
  test(`a new project is taken back after ${presses} presses, and no area is left`, async (t) => {
    const w = await world(t);
    if (presses === 2) await twice(w);
    else { await w.read(FIRST); await w.use(); }
    const r = await w.undo(w.made);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(all(w.s.db, 'SELECT * FROM sensitive_areas'), []);
  });
}

test('a person who changed an area and changed it back by Undo leaves the project takeable', async (t) => {
  const w = await world(t);
  await twice(w);
  const changed = await w.s.call('PATCH', `/api/areas/${(await w.found()).id}`, { globs: [...SECOND, 'mine/**'] });
  assert.equal((await w.undo(changed.json.changeId)).status, 200);
  assert.equal((await w.undo(w.made)).status, 200);
});

type World = Awaited<ReturnType<typeof world>>;
const BY_A_PERSON: Record<string, (w: World) => Promise<unknown>> = {
  'added a path': async (w) => w.s.call('PATCH', `/api/areas/${(await w.found()).id}`, { globs: [...SECOND, 'mine/**'] }),
  'removed a path': async (w) => w.s.call('PATCH', `/api/areas/${(await w.found()).id}`, { globs: ['server/auth.ts'] }),
  'renamed it': async (w) => w.s.call('PATCH', `/api/areas/${(await w.found()).id}`, { name: 'money' }),
  'removed a usual area': async (w) => w.s.call('DELETE', `/api/areas/${(await w.areas())[0]!.id}`),
  'added an area': async (w) => w.s.call('POST', `/api/projects/${w.id}/areas`, { name: 'payments', globs: ['pay/**'] }),
  'made the area of that name anew': async (w) => {
    await w.s.call('DELETE', `/api/areas/${(await w.found()).id}`);
    return w.s.call('POST', `/api/projects/${w.id}/areas`, { name: 'found in the code', globs: FIRST });
  },
};

for (const [what, change] of Object.entries(BY_A_PERSON)) {
  test(`taking back the project is refused after a person ${what}`, async (t) => {
    const w = await world(t);
    await twice(w);
    await change(w);
    const before = w.stored();
    const r = await w.undo(w.made);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal(r.json.code, 'project_has_work');
    assert.equal(w.stored(), before);
  });
}

test("another project's area of the same name is never changed", async (t) => {
  const w = await world(t);
  await w.read(FIRST);
  await w.use();
  const other = await w.project('garden');
  await other.read(['garden/key.ts']);
  await other.use();
  const theirs = await other.areas();
  await w.read(SECOND);
  await w.use();
  assert.deepEqual(await other.areas(), theirs);
  assert.deepEqual((await w.found()).globs, SECOND);
});
