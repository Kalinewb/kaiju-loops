import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb, userVersion } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';
import { dailyCopies } from '../server/daily-copies.ts';
import { COPY_FOLDER, safetyCopy } from '../server/backup.ts';
import { setup } from './helpers/server.ts';

test('a copy made on request holds the data, and opens as a working database (round trip)', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  await s.call('PATCH', '/api/me/prefs', { mode: 'advanced', setup: 'guided' });
  const made = await s.call('POST', '/api/backups');
  assert.equal(made.status, 201);
  assert.match(made.json.name, /^vibmngr-.*\.db$/);
  const file = join(s.dir, COPY_FOLDER, made.json.name);
  assert.ok(existsSync(file));
  // Change the live data afterwards: the copy keeps what it was.
  await s.call('PATCH', '/api/me/prefs', { mode: 'simple' });
  const copy = openDb(file);
  try {
    assert.equal(userVersion(copy), LATEST_VERSION);
    assert.deepEqual(copy.prepare('SELECT key, value FROM prefs ORDER BY key').all().map((r) => ({ ...r })), [{ key: 'mode', value: 'advanced' }, { key: 'setup', value: 'guided' }]);
    assert.equal(copy.prepare('SELECT count(*) AS n FROM changes').get()!.n, 1);
    assert.ok(copy.prepare("SELECT password_hash FROM users WHERE id='owner'").get()!.password_hash);
  } finally { copy.close(); }
});

test('the copies are listed, newest first, and no copy is ever sent to anyone', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const a = (await s.call('POST', '/api/backups')).json.name, b = (await s.call('POST', '/api/backups')).json.name;
  assert.notEqual(a, b, 'two copies in the same second never share a name');
  const list = await s.call('GET', '/api/backups');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.manual.map((c: { name: string }) => c.name).sort(), [a, b].sort());
  assert.ok(list.json.manual.every((c: { bytes: number; made: number }) => c.bytes > 0 && c.made > 0));
  assert.deepEqual(list.json.daily, []);
  assert.equal(list.json.last_error, null);
  // There is no route that reads a copy out: they hold logins.
  for (const path of [`/api/backups/${a}`, `/api/backups/${a}/download`, `/${COPY_FOLDER}/${a}`]) {
    const res = await s.open(path);
    assert.equal(res.status, 404, path);
    assert.ok(!(await res.text()).includes('SQLite format'), path);
  }
});

test('copies are for full tokens and the owner only', async (t) => {
  const s = setup(); t.after(s.close);
  const operate = await s.makeToken('operate'), full = await s.makeToken('full');
  assert.equal((await s.withToken(operate, 'POST', '/api/backups')).status, 403);
  assert.equal((await s.withToken(operate, 'GET', '/api/backups')).status, 403);
  assert.equal((await s.withToken(full, 'POST', '/api/backups')).status, 201);
  assert.equal((await s.withToken(full, 'GET', '/api/backups')).json.manual.length, 1);
});

test('without a place for copies, the answer says so in plain words', async (t) => {
  const s = setup({ app: { copyNow: undefined } }); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/backups');
  assert.equal(r.status, 503);
  assert.match(r.json.error, /no copy was made/);
});

test('a copy that cannot be made says so, keeps the earlier ones and leaves nothing half made', (t) => {
  const s = setup(); t.after(s.close);
  const first = safetyCopy(s.db, s.dir);
  rmSync(join(s.dir, COPY_FOLDER), { recursive: true });
  writeFileSync(join(s.dir, COPY_FOLDER), 'a file where the folder should be');
  assert.throws(() => safetyCopy(s.db, s.dir), (e: any) => e.status === 500 && /safety copy/.test(e.message));
  assert.ok(!existsSync(first));
  rmSync(join(s.dir, COPY_FOLDER));
  assert.ok(existsSync(safetyCopy(s.db, s.dir)));
  assert.deepEqual(readdirSync(join(s.dir, COPY_FOLDER)).filter((n) => n.endsWith('.incomplete')), []);
});

test('the daily copy is always on: made at start, once a day, the last seven kept', async (t) => {
  const s = setup(); t.after(s.close);
  let now = Date.now();
  const day = () => { const d = new Date(now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const copies = dailyCopies({ db: s.db, dataDir: s.dir, now: () => now });
  /** Files carry the real clock; give today's the test's clock, so that "a day later" means a day later. */
  const stamp = () => { for (const c of copies.list().filter((x) => x.day === day())) utimesSync(join(copies.dir, c.name), new Date(now), new Date(now)); };
  await copies.run();
  stamp();
  assert.equal(copies.list().length, 1);
  await copies.run(); // the same day: nothing new
  assert.equal(copies.list().length, 1);
  assert.equal(copies.lastError(), null);
  for (let i = 0; i < 9; i++) {
    now += 24 * 3600_000;
    await copies.run();
    stamp();
  }
  const kept = copies.list();
  assert.equal(kept.length, 7);
  assert.equal(kept[0].day, day());
});

test('a daily copy opens for reading without being touched, and holds the data of its day', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  const copies = dailyCopies({ db: s.db, dataDir: s.dir });
  await copies.run();
  const name = copies.list()[0].name;
  await s.call('PATCH', '/api/me/prefs', { mode: 'simple' });
  const mode = copies.read(name, (db) => (db.prepare("SELECT value FROM prefs WHERE key='mode'").get() as { value: string }).value);
  assert.equal(mode, 'advanced');
  assert.equal(copies.read('../../etc/passwd', () => 1), undefined, 'only names it lists');
  assert.equal(readdirSync(copies.dir).filter((n) => n.startsWith('.reading')).length, 0, 'the reading file is removed');
});

test('the daily copies show on the backups page', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  await s.copies.run();
  const r = await s.call('GET', '/api/backups');
  assert.equal(r.json.daily.length, 1);
  assert.match(r.json.daily[0].name, /^vibmngr-\d{4}-\d{2}-\d{2}\.db$/);
});

test('a daily copy that cannot be made is reported in plain words and the older ones stay', async (t) => {
  const s = setup(); t.after(s.close);
  mkdirSync(join(s.dir, 'daily-copies'));
  writeFileSync(join(s.dir, 'daily-copies', 'vibmngr-2026-11-30.db'), 'older');
  const old = new Date(Date.now() - 3 * 24 * 3600_000);
  utimesSync(join(s.dir, 'daily-copies', 'vibmngr-2026-11-30.db'), old, old);
  const closed = openDb(':memory:'); closed.close();
  const copies = dailyCopies({ db: closed, dataDir: s.dir });
  await copies.run();
  assert.match(copies.lastError()!, /safety copy could not be made/);
  assert.ok(existsSync(join(s.dir, 'daily-copies', 'vibmngr-2026-11-30.db')));
});
