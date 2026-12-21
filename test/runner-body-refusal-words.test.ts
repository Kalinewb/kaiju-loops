// A badly shaped body on the runner's join, hello, heartbeat and claim routes is refused with a code, a technical and a plain wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJoinCode } from '../server/engine/machines.ts';
import { RUNNER_BODY_REFUSAL_CODES, WORD_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

function refused(r: { status: number; json: any }, code: (typeof RUNNER_BODY_REFUSAL_CODES)[number], problem: string) {
  const w = words(code, { problem });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.ok(r.json.tech.includes(problem), r.json.tech);
  assert.equal(r.json.error, w.plain);
  assert.notEqual(w.tech, w.plain, 'the two wordings differ');
  assert.match(w.plain, /Nothing was changed\./);
}
const joinBody = (s: ReturnType<typeof setup>, body: unknown) => async () => s.read(await s.raw('/api/runner/join', { method: 'POST', body }));

test('the codes: exactly the four, each a word code', () => {
  assert.deepEqual([...RUNNER_BODY_REFUSAL_CODES].sort(), ['runner_claim_bad_body', 'runner_heartbeat_bad_body', 'runner_hello_bad_body', 'runner_join_bad_body']);
  for (const c of RUNNER_BODY_REFUSAL_CODES) assert.ok(WORD_CODES.includes(c), c);
});

test('a bad body on each of the four routes is refused with its code, and a good one is accepted', async (t) => {
  const s = setup(); t.after(s.close);
  const bad = await joinBody(s, { code: 5 })();
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'runner_join_bad_body');
  const problem = (bad.json.tech as string).split('(400): ')[1];
  assert.ok(problem && problem !== 'no detail', bad.json.tech);
  refused(bad, 'runner_join_bad_body', problem);

  const ok = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db).code, name: 'Laptop', cores: 4 } }));
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const token = ok.json.token as string;

  const cases: [string, (typeof RUNNER_BODY_REFUSAL_CODES)[number], unknown, string, unknown][] = [
    ['hello', 'runner_hello_bad_body', { providers: [{}] }, 'A provider report needs its kind, whether it works, and both wordings.', {}],
    ['heartbeat', 'runner_heartbeat_bad_body', { running: 'x' }, '"running" must list the ids of the jobs being run.', { running: [] }],
    ['claim', 'runner_claim_bad_body', { free_engineer_slots: 'a' }, 'Say how many engineer slots and test slots are free, as numbers.', { free_engineer_slots: 0, free_test_slots: 0 }],
  ];
  for (const [route, code, badBody, why, goodBody] of cases) {
    refused(await s.withToken(token, 'POST', `/api/runner/${route}`, badBody), code, why);
    const good = await s.withToken(token, 'POST', `/api/runner/${route}`, goodBody);
    assert.equal(good.status, 200, `${route}: ${JSON.stringify(good.json)}`);
  }
});
