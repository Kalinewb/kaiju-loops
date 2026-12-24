// The history line of a restore says from when the safety copy was that was put back, so that the owner can tell how far
// back the data went.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import { basename, join } from 'node:path';
import { COPY_FOLDER, safetyCopy } from '../server/backup.ts';
import { putCopyBack } from '../server/copy-back.ts';
import { engineContext } from '../server/engine/context.ts';
import { dayMonth } from '../shared/day-month.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import { all } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** Local times, so that the expected words are the same in every time zone. */
const COPY_MADE = new Date(new Date().getFullYear(), 8, 14, 23, 40, 30);
const KEPT_MADE = new Date(new Date().getFullYear(), 9, 3, 7, 5, 30);

async function start(t: TestContext) {
  const s = setup();
  t.after(s.close);
  await s.login();
  s.db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1), ('p2','S','Second',1)");
  return { ...s, ctx: engineContext({ db: s.db, dataDir: s.dir, publish: () => {} }) };
}
type World = Awaited<ReturnType<typeof start>>;

const lines = (s: World) => all<{ project_id: string; text_tech: string; text_plain: string }>(s.db,
  "SELECT project_id, text_tech, text_plain FROM events WHERE text_code='history_copy_back' ORDER BY project_id");

function assertNames(s: World, when: string) {
  const found = lines(s);
  assert.deepEqual(found.map((l) => l.project_id), ['p1', 'p2']);
  for (const { text_tech, text_plain } of found) {
    assert.equal(text_plain, `The safety copy from ${when} was put back, so what changed after that is not here any more. The data from just before was kept as a safety copy, under Account.`);
    assert.ok(text_tech.includes(` from ${when} put back`), text_tech);
    assert.doesNotMatch(text_plain, /vibmngr-|\.db/);
  }
}

test('the line of each project names the day and time of the copy that was put back', async (t) => {
  const s = await start(t);
  const file = safetyCopy(s.db, s.dir);
  utimesSync(file, COPY_MADE, COPY_MADE);

  putCopyBack(s.ctx, file);

  assertNames(s, '14 Sep 23:40');
});

test('a daily copy put back over HTTP is named by the time the list of copies gives for it', async (t) => {
  const s = await start(t);
  await s.copies.run();
  const { name } = s.copies.list()[0]!;
  utimesSync(join(s.copies.dir, name), COPY_MADE, COPY_MADE);
  const listed = (await s.call('GET', '/api/backups')).json.daily.find((c: { name: string }) => c.name === name);
  const made = Date.parse(listed.made);

  const r = await s.call('POST', `/api/backups/daily/${name}/restore`);

  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(`${dayMonth(made)} ${timeOfDay(made)}`, '14 Sep 23:40');
  assertNames(s, '14 Sep 23:40');
});

test('putting the kept copy back names the time of the kept copy', async (t) => {
  const s = await start(t);
  const file = safetyCopy(s.db, s.dir);
  utimesSync(file, COPY_MADE, COPY_MADE);
  const { kept } = putCopyBack(s.ctx, file);
  const keptFile = join(s.dir, COPY_FOLDER, kept);
  assert.notEqual(basename(file), kept);
  utimesSync(keptFile, KEPT_MADE, KEPT_MADE);

  putCopyBack(s.ctx, keptFile);

  assertNames(s, '3 Oct 07:05');
});

test('without the time of the copy both wordings are as before', () => {
  const { tech, plain } = words('history_copy_back', { copy: 'a.db', kept: 'b.db' });
  assert.equal(tech, 'safety copy a.db put back; the data from just before was kept as b.db');
  assert.equal(plain, 'A safety copy was put back, so what changed after it was made is not here any more. The data from just before was kept as a safety copy, under Account.');
});
