// The runner's join route and its token and events refusals, through the real routes: each has a status, a code, a technical and a plain wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJoinCode } from '../server/engine/machines.ts';
import { RUNNER_ROUTE_REFUSAL_CODES, WORD_CODES, words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

type Code = (typeof RUNNER_ROUTE_REFUSAL_CODES)[number];

function refused(r: { status: number; json: any }, status: number, code: Code, params?: WordParams) {
  const w = words(code, params);
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.equal(r.json.error, w.plain);
  assert.notEqual(w.tech, w.plain, 'the two wordings differ');
}
const join = async (s: ReturnType<typeof setup>, code: string, headers?: Record<string, string>) =>
  s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name: 'Laptop', cores: 4 }, headers }));

test('the codes: exactly the five, each a word code with both wordings', () => {
  assert.deepEqual([...RUNNER_ROUTE_REFUSAL_CODES].sort(), ['runner_events_bad_list', 'runner_join_needs_https', 'runner_join_too_many', 'runner_join_wrong_code', 'runner_token_no_machine']);
  for (const c of RUNNER_ROUTE_REFUSAL_CODES) {
    assert.ok(WORD_CODES.includes(c), c);
    const w = words(c, { minutes: 3 }); assert.ok(w.tech.length > 0 && w.plain.length > 0 && w.tech !== w.plain, c);
  }
});

test('joining over plain http from outside the home network is refused with its code', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await join(s, createJoinCode(s.db).code, { 'x-forwarded-for': '8.8.8.8' });
  refused(r, 403, 'runner_join_needs_https');
  assert.match(r.json.error, /HTTPS/);
});

test('a wrong or used join code is refused, and five wrong codes lock the address with the minutes', async (t) => {
  const s = setup(); t.after(s.close);
  const { code } = createJoinCode(s.db);
  assert.equal((await join(s, code)).status, 201);
  refused(await join(s, code), 401, 'runner_join_wrong_code');
  for (let i = 0; i < 4; i++) refused(await join(s, `vmj_wrong${i}xxxxxx`), 401, 'runner_join_wrong_code');
  const locked = await join(s, createJoinCode(s.db).code);
  assert.equal(locked.status, 429);
  const minutes = Number(/(\d+) minute/.exec(locked.json.error)?.[1]);
  assert.ok(minutes >= 1, locked.json.error);
  refused(locked, 429, 'runner_join_too_many', { minutes });
});

test('a token with no machine and a bad events list are refused with their codes', async (t) => {
  const s = setup(); t.after(s.close);
  const joined = await join(s, createJoinCode(s.db).code);
  const token = joined.json.token as string;
  const url = '/api/runner/jobs/J-1/events';
  refused(await s.withToken(token, 'POST', url, { events: 'nope' }), 400, 'runner_events_bad_list');
  refused(await s.withToken(token, 'POST', url, { events: new Array(501).fill({}) }), 400, 'runner_events_bad_list');
  // The database forbids a machine token without a machine, so the lookup answers "none" for this one request.
  const prepare = s.db.prepare.bind(s.db);
  s.db.prepare = ((sql: string) => /^SELECT machine_id FROM api_tokens/.test(sql) ? { get: () => ({ machine_id: null }) } : prepare(sql)) as typeof s.db.prepare;
  refused(await s.withToken(token, 'POST', url, { events: [] }), 403, 'runner_token_no_machine');
});
