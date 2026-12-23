// POST /api/backups/:kind/:name/restore: putting a safety copy back over HTTP (server/copy-back.ts does the work).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { engineContext } from '../server/engine/context.ts';
import { words } from '../shared/words.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

async function start(t: TestContext) {
  const s = setup();
  t.after(s.close);
  await s.login();
  s.db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p9','Z','Then',1)");
  return s;
}
type World = Awaited<ReturnType<typeof start>>;

const projectName = (s: World) => (s.db.prepare("SELECT name FROM projects WHERE id='p9'").get() as { name: string }).name;
const rename = (s: World, name: string) => { s.db.prepare("UPDATE projects SET name=? WHERE id='p9'").run(name); };
const address = (kind: string, name: string) => `/api/backups/${kind}/${encodeURIComponent(name)}/restore`;
const manualNames = async (s: World): Promise<string[]> => (await s.call('GET', '/api/backups')).json.manual.map((c: { name: string }) => c.name);

async function makeCopy(s: World, kind: 'daily' | 'manual'): Promise<string> {
  if (kind === 'manual') return (await s.call('POST', '/api/backups')).json.name;
  await s.copies.run();
  return s.copies.list()[0]!.name;
}

function refused(r: Reply, status: number, code: Parameters<typeof words>[0]) {
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.equal(r.json.error, words(code).plain);
  assert.equal(r.json.tech, words(code).tech);
}

for (const kind of ['daily', 'manual'] as const) {
  test(`a ${kind} copy is put back, the answer names the kept copy, and putting that one back undoes it`, async (t) => {
    const s = await start(t);
    const name = await makeCopy(s, kind);
    rename(s, 'Now');

    const r = await s.call('POST', address(kind, name));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(Object.keys(r.json).sort(), ['kept', 'note', 'ok']);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.note.code, 'copy_back_done');
    assert.equal(r.json.note.plain, words('copy_back_done', { stopped: 0 }).plain);
    assert.ok(r.json.note.tech);
    assert.equal(projectName(s), 'Then');
    assert.ok((await manualNames(s)).includes(r.json.kept));
    assert.equal((await s.login()).status, 200);

    const undone = await s.call('POST', address('manual', r.json.kept));
    assert.equal(undone.status, 200, JSON.stringify(undone.json));
    assert.equal(projectName(s), 'Now');
  });
}

test('only a name the list of that kind gives is put back; anything else is 404 and changes nothing', async (t) => {
  const s = await start(t);
  const manual = await makeCopy(s, 'manual');
  const daily = await makeCopy(s, 'daily');
  rename(s, 'Now');
  const before = await manualNames(s);
  const paths = [
    address('manual', 'vibmngr-nothing.db'),
    address('daily', manual),
    address('manual', daily),
    address('weekly', manual),
    address('manual', `../manual-copies/${manual}`),
    address('daily', '../vibmngr.db'),
    `/api/backups/manual/..%2F..%2Fvibmngr.db/restore`,
    `/api/backups/manual/x..${manual}/restore`,
    `/api/backups/daily/%2E%2E%2F${daily}/restore`,
  ];
  for (const path of paths) refused(await s.call('POST', path), 404, 'copy_back_gone');
  assert.equal(projectName(s), 'Now');
  assert.deepEqual(await manualNames(s), before);
});

test('a read and an operate token are refused, and a full token may', async (t) => {
  const s = await start(t);
  const name = await makeCopy(s, 'manual');
  rename(s, 'Now');
  for (const scope of ['read', 'operate']) {
    const r = await s.withToken(await s.makeToken(scope), 'POST', address('manual', name));
    assert.equal(r.status, 403, scope);
  }
  assert.equal(projectName(s), 'Now');
  const r = await s.withToken(await s.makeToken('full'), 'POST', address('manual', name));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(projectName(s), 'Then');
});

test('while a real computer works it is refused with both wordings', async (t) => {
  const s = await start(t);
  const name = await makeCopy(s, 'manual');
  const m = joinMachine(s.db, 'Laptop', Date.now());
  seedProject(s.db, m.machine_id);
  const ctx = engineContext({ db: s.db, dataDir: s.dir, publish: () => {} });
  assert.ok(claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 0 }));
  refused(await s.call('POST', address('manual', name)), 409, 'copy_back_working');
  assert.deepEqual(await manualNames(s), [name]);
});

test('without a place for copies it answers 503', async (t) => {
  const s = setup({ app: { copyNow: undefined } });
  t.after(s.close);
  await s.login();
  refused(await s.call('POST', address('manual', 'vibmngr-any.db')), 503, 'backup_no_place');
});
