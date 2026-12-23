// The four refusals of the preferences route: a status, a code, a technical and a plain wording; nothing is stored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { patchPrefs } from '../server/prefs.ts';
import { HttpError } from '../server/http/errors.ts';
import { PREFS_REFUSAL_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const TAIL = 'Choose a mode ("Simple" or "Advanced"), how the setup is shown ("Guided" or "All settings"), or both. Nothing was changed.';

async function stored(s: ReturnType<typeof setup>) {
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM prefs').get()!.n, 0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM changes').get()!.n, 0);
  const me = (await s.call('GET', '/api/me')).json;
  assert.equal(me.mode, 'simple');
  assert.equal(me.setup, 'guided');
}

test('every preferences refusal code has both wordings', () => {
  for (const code of PREFS_REFUSAL_CODES) {
    const w = words(code, { key: 'x' });
    assert.ok(w.tech && w.plain && w.tech !== w.plain, code);
  }
});

test('the plain sentences are the ones people already read', () => {
  assert.equal(words('prefs_bad_body').plain, TAIL);
  assert.equal(words('prefs_unknown_key', { key: 'colour' }).plain, `"colour" is not a preference VibMngr keeps. ${TAIL}`);
  assert.equal(words('prefs_bad_mode').plain, 'The mode must be "Simple" or "Advanced". Nothing was changed.');
  assert.equal(words('prefs_bad_setup').plain, 'The setup must be shown as "Guided" or "All settings". Nothing was changed.');
});

for (const [name, body, code, params] of [
  ['an unknown key', { colour: 'red' }, 'prefs_unknown_key', { key: 'colour' }],
  ['a bad mode', { mode: 'expert' }, 'prefs_bad_mode', {}],
  ['a bad setup view', { setup: 'wizard' }, 'prefs_bad_setup', {}],
] as const) {
  test(`${name} is refused over the route with a code and both wordings, and nothing is stored`, async (t) => {
    const s = setup(); t.after(s.close);
    await s.login();
    const r = await s.call('PATCH', '/api/me/prefs', body);
    const w = words(code, params);
    assert.equal(r.status, 400);
    assert.equal(r.json.error, w.plain);
    assert.equal(r.json.code, code);
    assert.equal(r.json.tech, w.tech);
    await stored(s);
  });
}

test('a body that is not an object is refused by the preferences check, and nothing is stored', async (t) => {
  const s = setup(); t.after(s.close);
  for (const body of [[], 'advanced', null, 3]) {
    let err: unknown;
    try { patchPrefs(s.db, body, { actor: 'owner', via: 'test' }); } catch (e) { err = e; }
    assert.ok(err instanceof HttpError);
    const w = words('prefs_bad_body');
    assert.equal(err.status, 400);
    assert.equal(err.message, w.plain);
    assert.deepEqual(err.extra, { code: 'prefs_bad_body', tech: w.tech });
  }
  await s.login();
  await stored(s);
});

test('an unknown key longer than 40 characters is cut in both wordings', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const key = 'k'.repeat(60);
  const r = await s.call('PATCH', '/api/me/prefs', { [key]: 1 });
  const cut = 'k'.repeat(40);
  assert.equal(r.status, 400);
  assert.ok(r.json.error.includes(`"${cut}"`) && !r.json.error.includes(`${cut}k`));
  assert.ok(r.json.tech.includes(`"${cut}"`) && !r.json.tech.includes(`${cut}k`));
  await stored(s);
});
