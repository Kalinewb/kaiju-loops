// The eight refusals of the runner's job report routes, through the real routes: each has a status, a code, a technical and a plain wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { MAX_LOG_BYTES, MAX_LOG_CHUNK } from '../server/engine/report.ts';
import { RUNNER_REFUSAL_CODES, WORD_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { seedProject } from './helpers/engine.ts';

type S = ReturnType<typeof setup>;
const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };

async function withJob(s: S, name = 'Laptop') {
  const { code } = createJoinCode(s.db);
  const j = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name, cores: 4 } }));
  assert.equal(j.status, 201);
  const token = j.json.token as string;
  seedProject(s.db, j.json.machine_id as string);
  const claimed = await s.withToken(token, 'POST', '/api/runner/claim', SLOTS);
  assert.ok(claimed.json.job, 'a job was claimed');
  return { token, jobId: claimed.json.job.id as string };
}
const putLog = async (s: S, token: string, jobId: string, offset: number | string, body: string) => s.read(await s.app.request(`/api/runner/jobs/${jobId}/log?offset=${offset}`, {
  method: 'PUT', headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '192.168.1.5', 'content-type': 'text/plain' }, body,
}));

function refused(r: { status: number; json: any }, status: number, code: (typeof RUNNER_REFUSAL_CODES)[number]) {
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.ok(typeof r.json.tech === 'string' && r.json.tech.length > 0, 'a technical wording');
  assert.equal(r.json.tech, words(code).tech);
  assert.equal(r.json.error, words(code).plain);
}

test('the codes: exactly the eight, each a word code with both wordings', () => {
  assert.deepEqual([...RUNNER_REFUSAL_CODES].sort(), ['runner_error_not_text', 'runner_job_not_handed', 'runner_job_not_yours', 'runner_log_bad_offset', 'runner_log_full', 'runner_log_gap', 'runner_log_no_place', 'runner_log_too_big']);
  for (const c of RUNNER_REFUSAL_CODES) {
    assert.ok(WORD_CODES.includes(c), c);
    const w = words(c); assert.ok(w.tech.length > 0 && w.plain.length > 0, c);
  }
});

test('a job that is not this machine\'s, a job never handed over, and an error that is not text', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  const url = `/api/runner/jobs/${m.jobId}/finish`;
  const { code } = createJoinCode(s.db);
  const stranger = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name: 'Stranger' } }));
  refused(await s.withToken(stranger.json.token, 'POST', url, { error: 'x' }), 404, 'runner_job_not_yours');
  refused(await s.withToken(m.token, 'POST', url, { error: 5 }), 400, 'runner_error_not_text');
  s.db.prepare("UPDATE jobs SET state='queued' WHERE id=?").run(m.jobId);
  refused(await s.withToken(m.token, 'POST', url, { error: 'x' }), 409, 'runner_job_not_handed');
});

test('the log refusals: a bad offset, a piece too big, a gap, a full log, and no place for logs', async (t) => {
  const s = setup(); t.after(s.close);
  const m = await withJob(s);
  refused(await putLog(s, m.token, m.jobId, -1, 'x'), 400, 'runner_log_bad_offset');
  refused(await putLog(s, m.token, m.jobId, 'abc', 'x'), 400, 'runner_log_bad_offset');
  refused(await putLog(s, m.token, m.jobId, 0, 'a'.repeat(MAX_LOG_CHUNK + 1)), 413, 'runner_log_too_big');
  assert.equal((await putLog(s, m.token, m.jobId, 0, 'hello')).status, 200);
  const gap = await putLog(s, m.token, m.jobId, 40, 'x');
  refused(gap, 409, 'runner_log_gap'); assert.equal(gap.json.size, 5);
  const dir = join(s.dir, 'logs', m.jobId); mkdirSync(dir, { recursive: true });
  const file = join(dir, 'job.log'); writeFileSync(file, ''); truncateSync(file, MAX_LOG_BYTES - 1);
  const full = await putLog(s, m.token, m.jobId, MAX_LOG_BYTES - 1, 'xy');
  refused(full, 413, 'runner_log_full'); assert.equal(full.json.size, MAX_LOG_BYTES - 1);
});

test('a server started without a place for logs refuses a log with its code', async (t) => {
  const s = setup({ app: { dataDir: '' } }); t.after(s.close);
  const m = await withJob(s);
  refused(await putLog(s, m.token, m.jobId, 0, 'x'), 503, 'runner_log_no_place');
});
