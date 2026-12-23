// A safety copy kept just before one was put back is told apart from one the owner asked for, by its name
// (server/backup.ts), and its unfinished file is cleared like any other (server/leftover-copies.ts).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { COPY_FOLDER, listSafetyCopies, safetyCopy } from '../server/backup.ts';
import { putCopyBack } from '../server/copy-back.ts';
import { engineContext } from '../server/engine/context.ts';
import { removeLeftoverCopies } from '../server/leftover-copies.ts';
import { setup } from './helpers/server.ts';

const STAMP = '2020-01-02T03-04-05-678Z';
const ASKED = /^vibmngr-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.db$/;
const KEPT = /^vibmngr-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-before-restore\.db$/;
const MINUTE = 60_000;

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
const listed = async (s: World): Promise<{ name: string; why: string }[]> => (await s.call('GET', '/api/backups')).json.manual;

test('a copy asked for keeps the old name, the one kept by putting it back says so, and both are listed', async (t) => {
  const s = await start(t);
  const asked = (await s.call('POST', '/api/backups')).json.name;
  assert.match(asked, ASKED);
  await new Promise((done) => setTimeout(done, 20)); // a later time for the second file
  const { kept } = putCopyBack(engineContext({ db: s.db, dataDir: s.dir, publish: () => {} }), join(s.dir, COPY_FOLDER, asked));
  assert.match(kept, KEPT);
  assert.deepEqual((await listed(s)).map((c) => [c.name, c.why]), [[kept, 'restore'], [asked, 'asked']]);
});

test('two copies before a restore in the same millisecond get different names, and both are listed', async (t) => {
  const s = await start(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2020-01-02T03:04:05.678Z') });
  const names = [safetyCopy(s.db, s.dir, 'restore'), safetyCopy(s.db, s.dir, 'restore'), safetyCopy(s.db, s.dir)].map((p) => basename(p));
  assert.deepEqual(names, [`vibmngr-${STAMP}-before-restore.db`, `vibmngr-${STAMP}-before-restore-2.db`, `vibmngr-${STAMP}.db`]);
  const why = Object.fromEntries(listSafetyCopies(s.dir).map((c) => [c.name, c.why]));
  assert.deepEqual(why, { [names[0]!]: 'restore', [names[1]!]: 'restore', [names[2]!]: 'asked' });
});

test('the kept copy is put back through the route, and the data is as it was before', async (t) => {
  const s = await start(t);
  const asked = (await s.call('POST', '/api/backups')).json.name;
  rename(s, 'Now');
  const first = await s.call('POST', `/api/backups/manual/${asked}/restore`);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.match(first.json.kept, KEPT);
  assert.equal(projectName(s), 'Then');
  const back = await s.call('POST', `/api/backups/manual/${first.json.kept}/restore`);
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.equal(projectName(s), 'Now');
  const names = (await listed(s)).map((c) => c.name);
  for (const name of [asked, first.json.kept, back.json.kept]) assert.ok(names.includes(name), `${name} is still there`);
});

test('old unfinished files with the new name go, new ones and finished or similar files stay', async (t) => {
  const s = await start(t);
  const dir = join(s.dir, COPY_FOLDER);
  mkdirSync(dir, { recursive: true });
  const put = (name: string, age: number) => {
    const path = join(dir, name);
    writeFileSync(path, 'logins');
    const then = new Date(Date.now() - age);
    utimesSync(path, then, then);
    return path;
  };
  const unfinished = (name: string) => [`${name}.incomplete`, `${name}.incomplete-journal`];
  const old = [`vibmngr-${STAMP}-before-restore.db`, `vibmngr-${STAMP}-before-restore-2.db`].flatMap(unfinished).map((n) => put(n, 120 * MINUTE));
  const fresh = unfinished(`vibmngr-${STAMP}-before-restore-3.db`).map((n) => put(n, MINUTE));
  const finished = put(`vibmngr-${STAMP}-before-restore.db`, 1000 * 24 * 60 * MINUTE);
  const similar = [
    `vibmngr-${STAMP}-before-restores.db`, `vibmngr-${STAMP}-before-restore-mine.db`, `vibmngr-${STAMP}-2-before-restore.db`,
    'vibmngr-before-restore.db', 'vibmngr-2020-before-restore.db',
  ];
  const others = [...similar, ...similar.flatMap(unfinished)].map((n) => put(n, 120 * MINUTE));

  removeLeftoverCopies(s.dir, Date.now());

  assert.deepEqual(old.filter((p) => existsSync(p)), []);
  for (const path of [...fresh, finished, ...others]) assert.ok(existsSync(path), path);
  assert.deepEqual(listSafetyCopies(s.dir).map((c) => c.name), [basename(finished)]);
});
