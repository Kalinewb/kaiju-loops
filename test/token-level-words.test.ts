// The names and lines of the access levels, held to what tokenMay() really allows, and the three refusals of a token
// that may not make a call, over HTTP through the real app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiTokens, PERSON_SCOPES, tokenMay } from '../server/auth.ts';
import { TOKEN_LEVELS } from '../shared/token-levels.ts';
import { TOKEN_LEVEL_REFUSAL_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

test('every level a person may choose is listed once, weakest first', () => {
  assert.deepEqual(TOKEN_LEVELS.map((l) => l.value), [...PERSON_SCOPES]);
  assert.deepEqual(TOKEN_LEVELS.map((l) => l.title), ['Look only', 'Do the work', 'Everything']);
});

test('"Look only" looks at ordinary things but not at access tokens or safety copies', () => {
  assert.equal(tokenMay('read', 'GET', '/api/now'), true);
  for (const path of ['/api/tokens', '/api/backups']) assert.equal(tokenMay('read', 'GET', path), false, path);
  assert.equal(tokenMay('read', 'PATCH', '/api/loops/p1/settings'), false);
});

test('"Do the work" is kept from what its line names, and may change a loop\'s settings', () => {
  for (const [method, path] of [
    ['GET', '/api/tokens'], ['POST', '/api/auth/change-password'], ['GET', '/api/backups'],
    ['POST', '/api/providers/connect'], ['PUT', '/api/providers/x/key'], ['POST', '/api/machines/join-code'],
  ]) assert.equal(tokenMay('operate', method, path), false, path);
  assert.equal(tokenMay('operate', 'PATCH', '/api/loops/p1/settings'), true);
});

test('"Do the work" cannot fill sample data', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.withToken(await s.makeToken('operate'), 'POST', '/api/sample');
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.equal(r.json.code, 'sample_owner_only');
});

function refused(r: Reply, code: (typeof TOKEN_LEVEL_REFUSAL_CODES)[number], need: string, scope: string) {
  const w = words(code, { scope, need });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.deepEqual(r.json, { error: w.plain, code, tech: w.tech, needs_scope: need, token_scope: scope });
  assert.ok(w.tech.length > 0);
  assert.notEqual(w.tech, w.plain);
}

test('a level that is too low is refused with the names the person chose', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.withToken(await s.makeToken('read'), 'PATCH', '/api/me/prefs', { mode: 'advanced' });
  refused(r, 'token_level_low', 'operate', 'read');
  assert.equal(r.json.error, 'This token cannot do that. It is for "Look only", and this needs "Do the work". Make another token on the Account page, or do it in the app yourself. Nothing was changed.');
  assert.match(r.json.tech, /\bread\b.*\boperate\b/);
});

test("a machine's token on another address is told it is for the machine's jobs", async (t) => {
  const s = setup(); t.after(s.close);
  s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1', 'Laptop')").run();
  const machine = new ApiTokens(s.db).create('Laptop', 'runner', 'm1').token;
  const r = await s.withToken(machine, 'GET', '/api/now');
  refused(r, 'token_machine_only', 'read', 'runner');
  assert.equal(r.json.error, "This token belongs to a machine, so it can only be used for the machine's own jobs. Nothing was changed.");
});

test("a person's token on a machine address is told the address is for machines", async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.withToken(await s.makeToken('full'), 'POST', '/api/runner/claim', {});
  refused(r, 'token_not_machine', 'runner', 'full');
  assert.equal(r.json.error, "This token cannot do that. This address is for machines that run jobs, and only a machine's own token can use it. Nothing was changed.");
});

test('no plain refusal shows the names the API uses', () => {
  assert.deepEqual([...TOKEN_LEVEL_REFUSAL_CODES], ['token_level_low', 'token_machine_only', 'token_not_machine']);
  const levels = [...PERSON_SCOPES, 'runner', 'damaged', undefined];
  for (const code of TOKEN_LEVEL_REFUSAL_CODES) for (const scope of levels) for (const need of levels) {
    assert.doesNotMatch(words(code, { scope, need }).plain, /\b(read|operate|full)\b|power level/i);
  }
});
