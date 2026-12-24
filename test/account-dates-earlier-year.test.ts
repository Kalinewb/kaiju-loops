// Access tokens (web/src/screens/account/AccessTokens.tsx) and the history line of a safety copy that was put back
// (server/copy-back.ts) name the year of a day that is not in this year.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { safetyCopy } from '../server/backup.ts';
import { putCopyBack } from '../server/copy-back.ts';
import { engineContext } from '../server/engine/context.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { all } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const { AccessTokens } = await import('../web/src/screens/account/AccessTokens.tsx');
const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const YEAR = new Date().getFullYear();
// September, so that the days exist in every year. Local times, so that the words are the same in every time zone.
const at = (year: number, day = 14) => new Date(year, 8, day, 23, 40, 30).getTime();

const nodes = (box: unknown) => (box as { all(): Node_[] }).all();
const listed = (box: unknown, label: string) =>
  nodes(box).find((n) => n.nodeName === 'UL' && n.attributes['aria-label'] === label)!.childNodes.map((n) => n.textContent);

async function tokens(t: TestContext, list: object[]) {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(AccessTokens) }));
  m.net.on('GET /api/tokens', () => list);
  await press(byText(m.box, 'button', 'Show access tokens'));
  await m.settle();
  return listed(m.box, 'Access tokens');
}
const token = (id: string, name: string, created_at: number, last_used: number | null) => ({ id, name, scope: 'read', created_at, last_used });

test('a token names the year only after a day that is not in this year', async (t) => {
  const rows = await tokens(t, [
    token('t1', 'Old, in use', at(YEAR - 1), at(YEAR, 15)),
    token('t2', 'Old', at(YEAR - 1), at(YEAR - 1, 15)),
    token('t3', 'New', at(YEAR), null),
  ]);
  assert.deepEqual(rows, [
    `Old, in useLook only · Made 14 Sep ${YEAR - 1} · Last used 15 SepRemove`,
    `OldLook only · Made 14 Sep ${YEAR - 1} · Last used 15 Sep ${YEAR - 1}Remove`,
    'NewLook only · Made 14 Sep · Never usedRemove',
  ]);
});

test('tokens made on one day and month in two years read differently', async (t) => {
  const rows = await tokens(t, [token('t1', 'Script', at(YEAR - 1), null), token('t2', 'Script', at(YEAR - 2), null)]);
  assert.deepEqual(rows, [YEAR - 1, YEAR - 2].map((y) => `ScriptLook only · Made 14 Sep ${y} · Never usedRemove`));
});

/** Puts back a safety copy whose file is from `made`. Returns the history lines and what the list of copies answered. */
async function putBack(t: TestContext, made: number) {
  const s = setup();
  t.after(s.close);
  await s.login();
  s.db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1), ('p2','S','Second',1)");
  const file = safetyCopy(s.db, s.dir);
  utimesSync(file, new Date(made), new Date(made));
  const backups = (await s.call('GET', '/api/backups')).json;
  putCopyBack(engineContext({ db: s.db, dataDir: s.dir, publish: () => {} }), file);
  const lines = all<{ project_id: string; text_tech: string; text_plain: string }>(s.db,
    "SELECT project_id, text_tech, text_plain FROM events WHERE text_code='history_copy_back' ORDER BY project_id");
  assert.deepEqual(lines.map((l) => l.project_id), ['p1', 'p2']);
  return { lines, backups };
}

/** The day, year and time the Account page's row gives for the one copy made on request. */
async function rowTime(t: TestContext, backups: object) {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(SafetyCopies) }));
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' }); });
  m.net.on('GET /api/backups', () => backups);
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  const rows = listed(m.box, 'Made when you asked');
  assert.equal(rows.length, 1);
  return rows[0]!.split(' · ')[0]!;
}

for (const [title, year, day] of [
  ['of last year is named with its year', YEAR - 1, `14 Sep ${YEAR - 1}`],
  ['of this year is named without a year', YEAR, '14 Sep'],
] as const) {
  test(`the history line of a safety copy ${title}, as the list under Account names it`, async (t) => {
    const made = at(year);
    const when = `${day} ${timeOfDay(made)}`;
    const { lines, backups } = await putBack(t, made);
    for (const { text_tech, text_plain } of lines) {
      assert.equal(text_plain, `The safety copy from ${when} was put back, so what changed after that is not here any more. The data from just before was kept as a safety copy, under Account.`);
      assert.ok(text_tech.includes(` from ${when} put back`), text_tech);
    }
    assert.equal(await rowTime(t, backups), when);
  });
}
