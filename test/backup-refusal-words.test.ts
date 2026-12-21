// The safety-copy refusals and the daily copy's failure: each is a word code with a technical and a plain wording,
// and the plain wording is the sentence the owner has always read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../server/db.ts';
import { dailyCopies } from '../server/daily-copies.ts';
import { COPY_FOLDER, safetyCopy } from '../server/backup.ts';
import { BACKUP_REFUSAL_CODES, isWordCode, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const SENTENCES = {
  backup_no_place: 'VibMngr was started without a place for safety copies, so no copy was made. Ask whoever set up VibMngr to start it the usual way.',
  backup_not_copied: 'VibMngr could not make a safety copy of its data. Ask whoever set up VibMngr to check the free disk space on the server, then try again.',
  backup_daily_failed: "Today's safety copy could not be made, so the copies from earlier days were kept. The disk may be full: ask whoever set up VibMngr to free some space.",
} as const;

test('the three safety-copy codes are word codes with a technical and a plain wording that differ', () => {
  for (const [code, sentence] of Object.entries(SENTENCES)) {
    assert.ok(isWordCode(code), code);
    const w = words(code);
    assert.equal(w.plain, sentence, code);
    assert.ok(w.tech.length > 0, code);
    assert.notEqual(w.tech, w.plain, code);
  }
  const techs = Object.keys(SENTENCES).map((code) => words(code as keyof typeof SENTENCES).tech);
  assert.equal(new Set(techs).size, techs.length, 'each technical wording is its own');
});

test('the plain wordings hold no path, folder name, status or code', () => {
  for (const code of Object.keys(SENTENCES) as (keyof typeof SENTENCES)[]) {
    assert.doesNotMatch(words(code).plain, /manual-copies|daily-copies|\/|\b\d{3}\b|_/, code);
  }
});

test('BACKUP_REFUSAL_CODES lists exactly the two refusals of a copy asked for', () => {
  assert.deepEqual([...BACKUP_REFUSAL_CODES], ['backup_no_place', 'backup_not_copied']);
});

test('without a place for copies, POST /api/backups answers 503 with backup_no_place and both wordings', async (t) => {
  const s = setup({ app: { copyNow: undefined } }); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/backups');
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'backup_no_place');
  assert.equal(r.json.tech, words('backup_no_place').tech);
  assert.equal(r.json.error, words('backup_no_place').plain);
  assert.equal(r.json.error, SENTENCES.backup_no_place);
});

test('a copy that cannot be made throws 500 with backup_not_copied and both wordings', (t) => {
  const s = setup(); t.after(s.close);
  writeFileSync(join(s.dir, COPY_FOLDER), 'a file where the folder should be');
  assert.throws(() => safetyCopy(s.db, s.dir), (e: any) => {
    assert.equal(e.status, 500);
    assert.deepEqual(e.extra, { code: 'backup_not_copied', tech: words('backup_not_copied').tech });
    assert.equal(e.message, words('backup_not_copied').plain);
    assert.equal(e.message, SENTENCES.backup_not_copied);
    return true;
  });
});

test('a copy that cannot be made answers 500 over HTTP with the code, the technical wording and the plain sentence', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  writeFileSync(join(s.dir, COPY_FOLDER), 'a file where the folder should be');
  const r = await s.call('POST', '/api/backups');
  assert.equal(r.status, 500);
  assert.equal(r.json.code, 'backup_not_copied');
  assert.equal(r.json.tech, words('backup_not_copied').tech);
  assert.equal(r.json.error, SENTENCES.backup_not_copied);
});

test('after a daily copy fails, lastError() is the plain wording of backup_daily_failed, and the page gets it as text', async (t) => {
  const s = setup(); t.after(s.close);
  mkdirSync(join(s.dir, 'daily-copies'));
  const older = join(s.dir, 'daily-copies', 'vibmngr-2026-11-30.db');
  writeFileSync(older, 'older');
  const old = new Date(Date.now() - 3 * 24 * 3600_000);
  utimesSync(older, old, old);
  const closed = openDb(':memory:'); closed.close();
  const copies = dailyCopies({ db: closed, dataDir: s.dir });
  assert.equal(copies.lastError(), null);
  await copies.run();
  assert.equal(copies.lastError(), words('backup_daily_failed').plain);
  assert.equal(copies.lastError(), SENTENCES.backup_daily_failed);
  assert.ok(existsSync(older), 'the earlier copy is kept');
});

test('a daily copy that works after a failed one clears lastError()', async (t) => {
  const s = setup(); t.after(s.close);
  // A file where the folder should be makes the first run fail; removing it lets the next one work.
  writeFileSync(join(s.dir, 'daily-copies'), 'a file where the folder should be');
  const copies = dailyCopies({ db: s.db, dataDir: s.dir });
  await copies.run();
  assert.equal(copies.lastError(), SENTENCES.backup_daily_failed);
  rmSync(join(s.dir, 'daily-copies'));
  await copies.run();
  assert.equal(copies.lastError(), null);
  assert.equal(copies.list().length, 1);
});
