// A result or an event the machine sends that cannot be read, and a job whose task is gone: each refused with a word code, a technical and a plain wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createJoinCode } from '../server/engine/machines.ts';
import { buildPayload } from '../server/engine/payload.ts';
import { RUNNER_PARSE_REFUSAL_CODES, RUNNER_REFUSAL_CODES, WORD_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { seedProject } from './helpers/engine.ts';

async function withJob(s: ReturnType<typeof setup>) {
  const { code } = createJoinCode(s.db);
  const j = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name: 'Laptop', cores: 4 } }));
  assert.equal(j.status, 201);
  seedProject(s.db, j.json.machine_id as string);
  const claimed = await s.withToken(j.json.token, 'POST', '/api/runner/claim', { free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(claimed.json.job, 'a job was claimed');
  return { token: j.json.token as string, jobId: claimed.json.job.id as string };
}
const count = (s: ReturnType<typeof setup>, table: string) => (s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

test('the three codes are word codes with different wordings, and the pinned list is unchanged', () => {
  assert.deepEqual([...RUNNER_PARSE_REFUSAL_CODES], ['runner_result_bad', 'runner_event_bad', 'runner_job_task_gone']);
  for (const c of RUNNER_PARSE_REFUSAL_CODES) {
    assert.ok(WORD_CODES.includes(c), c);
    const w = words(c, { problem: 'x' }); assert.ok(w.tech.length > 0 && w.plain.length > 0 && w.tech !== w.plain, c);
    assert.ok(!(RUNNER_REFUSAL_CODES as readonly string[]).includes(c), c);
  }
});

test('a finish with a result that cannot be read is refused with its code', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const r = await s.withToken(m.token, 'POST', `/api/runner/jobs/${m.jobId}/finish`, { result: { nonsense: true } });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.code, 'runner_result_bad');
  assert.equal(r.json.error, words('runner_result_bad').plain);
  assert.match(r.json.error, /Nothing was changed\.$/);
  assert.ok(r.json.tech.startsWith('finish refused'), r.json.tech);
  assert.notEqual(r.json.tech, r.json.error);
});

test('an events piece with one unreadable event is refused with its code and stores none', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const good = { id: randomUUID(), kind: 'check_run', data: { layer: 'own', cmd: 'x', tree_sha: null, exit: 0, ok: true, duration_ms: 1 } };
  const before = count(s, 'check_runs');
  const r = await s.withToken(m.token, 'POST', `/api/runner/jobs/${m.jobId}/events`, { events: [good, { id: randomUUID(), kind: 'mystery', data: {} }] });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json.code, 'runner_event_bad');
  assert.equal(r.json.error, words('runner_event_bad').plain);
  assert.match(r.json.error, /Nothing was stored\.$/);
  assert.ok(r.json.tech.startsWith('events refused') && r.json.tech.length > 'events refused'.length + 20, r.json.tech);
  assert.equal(count(s, 'check_runs'), before);
});

test('a job whose task is gone is refused with its code', async (t) => {
  const s = setup(); t.after(s.close);
  await withJob(s);
  const att = s.db.prepare('SELECT id, task_id FROM attempts LIMIT 1').get() as { id: string; task_id: string };
  assert.throws(() => buildPayload(s.db, 'build', 'no-such-task', att.id), (e: any) => {
    assert.equal(e.status, 404); assert.equal(e.extra.code, 'runner_job_task_gone');
    assert.equal(e.message, words('runner_job_task_gone').plain);
    return true;
  });
});
