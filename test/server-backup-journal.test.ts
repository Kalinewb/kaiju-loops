import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { COPY_FOLDER, safetyCopy } from '../server/backup.ts';
import { words } from '../shared/words.ts';

test('a failed copy leaves neither its unfinished file nor its journal, and earlier copies keep their bytes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const copies = join(dir, COPY_FOLDER);
  mkdirSync(copies);
  const earlier = 'vibmngr-2026-01-01T00-00-00-000Z.db';
  writeFileSync(join(copies, earlier), 'the earlier copy');

  let written: string[] = [];
  const broken = {
    prepare: () => ({
      run(path: string) {
        writeFileSync(path, 'half');
        writeFileSync(`${path}-journal`, 'journal');
        written = readdirSync(copies);
        throw new Error('the disk is full');
      },
    }),
  } as unknown as DatabaseSync;

  assert.throws(() => safetyCopy(broken, dir), { message: words('backup_not_copied').plain });
  assert.equal(written.length, 3, 'both files were there before the clean-up');
  assert.deepEqual(readdirSync(copies), [earlier]);
  assert.equal(readFileSync(join(copies, earlier), 'utf8'), 'the earlier copy');
});
