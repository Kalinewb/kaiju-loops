// Putting a safety copy back when no copy of the present data can be made first: the refusal says that nothing changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { COPY_FOLDER } from '../server/backup.ts';
import { COPY_BACK_REFUSAL_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const TECH = 'restore refused: the safety copy of the present data could not be written to the manual-copies folder; no data changed and the cause is in the server log (500)';
const PLAIN = 'The safety copy was not put back, because VibMngr could not first make a copy of how things are now. Nothing was changed. Ask whoever set up VibMngr to check the free disk space on the server, then try again.';

const rows = (db: DatabaseSync) => Object.fromEntries((db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[])
  .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map((r) => ({ ...r }))]));

test('the refusal has both wordings and is one of the reasons putting a copy back can give', () => {
  assert.equal(words('copy_back_not_kept').tech, TECH);
  assert.equal(words('copy_back_not_kept').plain, PLAIN);
  assert.ok((COPY_BACK_REFUSAL_CODES as readonly string[]).includes('copy_back_not_kept'));
});

test('without a usable folder for the present data, putting a copy back says so and changes nothing', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p9','Z','Then',1)");
  await s.copies.run();
  const { name } = s.copies.list()[0]!;
  s.db.exec("UPDATE projects SET name='Now' WHERE id='p9'");
  writeFileSync(join(s.dir, COPY_FOLDER), 'a file where the folder should be');
  t.mock.method(console, 'error', () => {});
  const before = rows(s.db);

  const r = await s.call('POST', `/api/backups/daily/${encodeURIComponent(name)}/restore`);

  assert.equal(r.status, 500, JSON.stringify(r.json));
  assert.equal(r.json.code, 'copy_back_not_kept');
  assert.equal(r.json.tech, TECH);
  assert.equal(r.json.error, PLAIN);
  assert.deepEqual(rows(s.db), before);
  assert.deepEqual(readdirSync(s.dir).filter((n) => n.startsWith('.restoring')), []);

  const asked = await s.call('POST', '/api/backups');
  assert.equal(asked.status, 500);
  assert.equal(asked.json.code, 'backup_not_copied');
});
