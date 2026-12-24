// What a project's history and Now say after a safety copy is put back: one line per real project, so that the owner can
// tell why newer tasks are gone.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safetyCopy } from '../server/backup.ts';
import { putCopyBack } from '../server/copy-back.ts';
import { engineContext } from '../server/engine/context.ts';
import { fillSampleData } from '../server/engine/sample.ts';
import { dayMonth } from '../shared/day-month.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const plainFrom = (made: string) => `The safety copy from ${made} was put back, so what changed after that is not here any more. The data from just before was kept as a safety copy, under Account.`;

/** Two real projects and the sample data, and a safety copy of them. */
async function start(t: TestContext) {
  const s = setup();
  t.after(s.close);
  await s.login();
  const m = joinMachine(s.db, 'Laptop', Date.now());
  seedProject(s.db, m.machine_id);
  s.db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','S','Second',1)");
  fillSampleData(s.db, Date.now());
  const ctx = engineContext({ db: s.db, dataDir: s.dir, publish: () => {} });
  const file = safetyCopy(s.db, s.dir);
  const at = Math.round(statSync(file).mtimeMs);
  const made = `${dayMonth(at)} ${timeOfDay(at)}`;
  return { ...s, ctx, file, made, plain: plainFrom(made) };
}
type World = Awaited<ReturnType<typeof start>>;

const lines = (s: World) => all<{ project_id: string; task_id: string | null; actor_kind: string; kind: string; text_tech: string; text_plain: string }>(s.db,
  "SELECT project_id, task_id, actor_kind, kind, text_tech, text_plain FROM events WHERE text_code='history_copy_back' ORDER BY project_id").map((e) => ({ ...e }));

const moves = async (s: World, project = ''): Promise<{ tech: string; plain: string }[]> =>
  (await s.call('GET', `/api/now?since=0${project && `&project=${project}`}`)).json.moves.map((m: { text: { tech: string; plain: string } }) => m.text);

test('each real project gets one line with both wordings and no task, and no sample project does', async (t) => {
  const s = await start(t);
  assert.ok(all(s.db, "SELECT id FROM projects WHERE id LIKE 'sample-%'").length > 0);

  const { kept } = putCopyBack(s.ctx, s.file);

  const { tech, plain } = words('history_copy_back', { copy: basename(s.file), kept, made: s.made });
  assert.equal(plain, s.plain);
  const line = { task_id: null, actor_kind: 'system', kind: 'loop', text_tech: tech, text_plain: s.plain };
  assert.deepEqual(lines(s), [{ project_id: 'p1', ...line }, { project_id: 'p2', ...line }]);
});

test('Now shows the line, for all projects with the project named, and for one project', async (t) => {
  const s = await start(t);
  putCopyBack(s.ctx, s.file);

  const everywhere = (await moves(s)).map((m) => m.plain);
  assert.ok(everywhere.includes(`Notch: ${s.plain}`), everywhere.join('\n'));
  assert.ok(everywhere.includes(`Second: ${s.plain}`), everywhere.join('\n'));
  assert.deepEqual((await moves(s, 'p2')).map((m) => m.plain).filter((p) => p.includes(s.plain)), [s.plain]);
});

test('a restore that is refused or fails writes no line', async (t) => {
  const s = await start(t);
  const damaged = join(s.dir, 'damaged.db');
  writeFileSync(damaged, 'this is not a database at all, only some text '.repeat(200));
  assert.throws(() => putCopyBack(s.ctx, damaged), { message: words('copy_back_damaged').plain });
  assert.deepEqual(lines(s), []);

  // A failure in the middle: the rows are already replaced when the broken one is found.
  const file = join(s.dir, 'broken.db');
  copyFileSync(s.file, file);
  const broken = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  broken.exec("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('lost-goal','nobody',1,'Lost',1)");
  broken.close();
  t.mock.method(console, 'error', () => {});
  assert.throws(() => putCopyBack(s.ctx, file), { message: words('copy_back_failed').plain });
  assert.deepEqual(lines(s), []);
});

test('putting the kept copy back leaves one line per real project, not two', async (t) => {
  const s = await start(t);
  const { kept } = putCopyBack(s.ctx, s.file);

  putCopyBack(s.ctx, join(s.dir, 'manual-copies', kept));

  assert.deepEqual(lines(s).map((l) => l.project_id), ['p1', 'p2']);
});

test('the plain words name no file, and the technical words name both copies without a folder', async (t) => {
  const s = await start(t);
  const { kept } = putCopyBack(s.ctx, s.file);

  for (const { text_tech, text_plain } of lines(s)) {
    assert.doesNotMatch(text_plain, /vibmngr-|\.db/);
    assert.ok(text_tech.includes(basename(s.file)) && text_tech.includes(kept), text_tech);
    assert.doesNotMatch(text_tech, /[/\\]/);
  }
  assert.notEqual(basename(s.file), kept);
});
