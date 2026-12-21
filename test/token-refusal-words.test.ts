// The four refusals of the token routes and of a body that is not a JSON object, over HTTP through the real app:
// each has a status, a code, a technical wording and the plain sentence as the message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PERSON_SCOPES } from '../server/auth.ts';
import { TOKEN_REFUSAL_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

function refused(r: Reply, status: number, code: (typeof TOKEN_REFUSAL_CODES)[number], plain: string) {
  assert.equal(r.status, status);
  assert.equal(r.json.code, code);
  assert.equal(typeof r.json.tech, 'string');
  assert.ok(r.json.tech.length > 0);
  assert.equal(r.json.tech, words(code, { levels: PERSON_SCOPES.join(', ') }).tech);
  assert.equal(r.json.error, plain);
}

test('a token name or power level that is not text is refused with token_text_needed', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  refused(await s.call('POST', '/api/tokens', { name: 5, scope: 'read' }), 400, 'token_text_needed', 'Write the token name and power level as text, then send them again.');
  refused(await s.call('POST', '/api/tokens', { name: 'x', scope: ['read'] }), 400, 'token_text_needed', 'Write the token name and power level as text, then send them again.');
});

test('an unknown power level is refused with token_bad_scope, and the answer names the allowed levels', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/tokens', { name: 'x', scope: 'root' });
  refused(r, 400, 'token_bad_scope', `Unknown token power level. Use one of: ${PERSON_SCOPES.join(', ')}. A machine's token is made by adding a machine.`);
  for (const level of PERSON_SCOPES) assert.ok(r.json.error.includes(level));
});

test('a token that revokes itself is refused with token_revoke_self', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const made = (await s.call('POST', '/api/tokens', { name: 'f', scope: 'full' })).json;
  refused(await s.withToken(made.token, 'DELETE', `/api/tokens/${made.id}`), 409, 'token_revoke_self', 'This is the token making this request, so it cannot revoke itself. Revoke it in the app.');
});

test('a body that is an array is refused with json_not_object', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  refused(await s.call('POST', '/api/tokens', []), 400, 'json_not_object', 'The request was not valid JSON. Send a JSON object.');
});

test('TOKEN_REFUSAL_CODES lists exactly the four, and each is a word code', () => {
  assert.deepEqual([...TOKEN_REFUSAL_CODES].sort(), ['json_not_object', 'token_bad_scope', 'token_revoke_self', 'token_text_needed']);
  for (const code of TOKEN_REFUSAL_CODES) {
    const w = words(code, { levels: 'read, operate, full' });
    assert.equal(w.code, code);
    assert.ok(w.tech.length > 0 && w.plain.length > 0);
    assert.notEqual(w.tech, w.plain);
    assert.ok(!/[A-Za-z]\/[A-Za-z]/.test(w.plain));
  }
});
