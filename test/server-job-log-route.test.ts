// GET /api/jobs/:id/log: the end of a job's log, read by byte range, from the file the job's own row names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOB_LOG_TAIL_BYTES } from '../shared/job-log.ts';
import { JOB_LOG_REFUSAL_CODES, RUNNER_REFUSAL_CODES, words } from '../shared/words.ts';
import { createJob } from '../server/engine/jobs.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

type S = ReturnType<typeof setup>;

/** A job of the seeded project, leased to its machine, with `log` (text or bytes) stored where the runner route keeps it. */
function jobWith(s: S, log?: string | Buffer) {
  let machineId = (s.db.prepare('SELECT id FROM machines LIMIT 1').get() as { id: string } | undefined)?.id;
  if (!machineId) { machineId = joinMachine(s.db).machine_id; seedProject(s.db, machineId); }
  const id = createJob(s.db, { kind: 'build', projectId: 'p1', taskId: 'N-1', machineId }, Date.now());
  s.db.prepare("UPDATE jobs SET state='leased' WHERE id=?").run(id);
  if (log !== undefined) place(s, id, log);
  return id;
}
function place(s: S, folder: string, log: string | Buffer) {
  mkdirSync(join(s.dir, 'logs', folder), { recursive: true });
  writeFileSync(join(s.dir, 'logs', folder, 'job.log'), log);
}
const read = (s: S, id: string) => s.call('GET', `/api/jobs/${id}/log`);

test('a short log answers its whole text, from 0, its size, and done only once the job has ended', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const text = 'first line\nsecond line é €\n';
  const id = jobWith(s, text);
  const r = await read(s, id);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { text, from: 0, size: Buffer.byteLength(text), done: false });
  s.db.prepare("UPDATE jobs SET state='queued' WHERE id=?").run(id);
  assert.equal((await read(s, id)).json.done, false, 'a queued job is not done');
  for (const state of ['done', 'failed', 'lost']) {
    s.db.prepare('UPDATE jobs SET state=? WHERE id=?').run(state, id);
    const ended = await read(s, id);
    assert.equal(ended.json.done, true, state);
    assert.equal(ended.json.text, text);
  }
});

test('a log exactly as long as the tail is answered whole', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const text = ('x'.repeat(99) + '\n').repeat(JOB_LOG_TAIL_BYTES / 100).padEnd(JOB_LOG_TAIL_BYTES, 'y');
  assert.equal(Buffer.byteLength(text), JOB_LOG_TAIL_BYTES);
  const r = await read(s, jobWith(s, text));
  assert.equal(r.json.from, 0); assert.equal(r.json.size, JOB_LOG_TAIL_BYTES); assert.equal(r.json.text, text);
});

test('a log longer than the tail answers only its end, from the start of a line', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${String(i).padStart(5, '0')} ${'.'.repeat(30)}`);
  const text = lines.join('\n') + '\n';
  const bytes = Buffer.from(text);
  assert.ok(bytes.length > JOB_LOG_TAIL_BYTES * 2);
  const r = await read(s, jobWith(s, bytes));
  assert.equal(r.status, 200);
  assert.equal(r.json.size, bytes.length);
  assert.ok(r.json.from > bytes.length - JOB_LOG_TAIL_BYTES - 1, 'it starts inside the tail');
  assert.ok(Buffer.byteLength(r.json.text) <= JOB_LOG_TAIL_BYTES);
  assert.equal(r.json.from + Buffer.byteLength(r.json.text), r.json.size);
  assert.equal(bytes[r.json.from - 1], 0x0a, 'the byte before the text is a line break');
  assert.match(r.json.text, /^line \d{5} \.{30}\n/, 'the text begins with a whole line');
  assert.ok(r.json.text.endsWith(lines[4999] + '\n'));
  assert.equal(r.json.text, bytes.subarray(r.json.from).toString('utf8'));
});

test('a tail cut inside a multi-byte character holds no broken character', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  // No line break anywhere, so the text must start at a whole character. Each size puts the cut in another place of the character.
  for (const [ch, width] of [['é', 2], ['€', 3], ['😀', 4]] as const) {
    for (let extra = 0; extra < width; extra++) {
      const bytes = Buffer.concat([Buffer.from('a'.repeat(extra)), Buffer.from(ch.repeat(Math.ceil(JOB_LOG_TAIL_BYTES / width) + 3))]);
      const r = await read(s, jobWith(s, bytes));
      assert.equal(r.status, 200);
      assert.ok(!r.json.text.includes('\uFFFD'), `${ch} +${extra}: no broken character`);
      assert.equal(r.json.size, bytes.length);
      assert.equal(r.json.from + Buffer.byteLength(r.json.text), r.json.size, `${ch} +${extra}: from and text reach the end`);
      assert.ok(r.json.text.length > 0 && r.json.text === r.json.text.match(new RegExp(`(?:${ch})*$`, 'u'))![0].slice(-r.json.text.length), `${ch} +${extra}: only whole characters`);
      assert.ok(Buffer.byteLength(r.json.text) <= JOB_LOG_TAIL_BYTES);
      assert.ok(Buffer.byteLength(r.json.text) > JOB_LOG_TAIL_BYTES - width, `${ch} +${extra}: at most one character was dropped`);
    }
  }
});

test('a job that has no log file yet answers an empty log', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const id = jobWith(s);
  const r = await read(s, id);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { text: '', from: 0, size: 0, done: false });
  s.db.prepare("UPDATE jobs SET state='failed' WHERE id=?").run(id);
  assert.deepEqual((await read(s, id)).json, { text: '', from: 0, size: 0, done: true });
});

test('an unknown id is not found, and a name that climbs out of the job folder never reads a file', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const id = jobWith(s, 'this job\n');
  const other = 'SECRET-OF-ANOTHER-FOLDER';
  writeFileSync(join(s.dir, 'logs', 'job.log'), other);
  writeFileSync(join(s.dir, 'logs', id, 'extra.log'), other);
  mkdirSync(join(s.dir, 'logs', 'other'), { recursive: true });
  writeFileSync(join(s.dir, 'logs', 'other', 'job.log'), other);
  const gone = words('job_log_no_job');
  assert.notEqual(gone.tech, gone.plain);
  assert.doesNotMatch(gone.plain, /[0-9a-f]{8}-|\/|\bjob_log\b/);
  // A literal '..' is folded away by the address parser before any route sees it (the address becomes /api/log): it is not found either.
  const folded = await s.call('GET', '/api/jobs/../log');
  assert.equal(folded.status, 404);
  assert.ok(!JSON.stringify(folded.json).includes(other));
  for (const bad of ['nope', '..%2F', '..%2Fother', `..%2F${id}`, `${id}%2F..%2Fother`, `${id}.`, `${id}%2Fextra`, `..%2F..%2Flogs%2Fother`, 'other', 'a b', '%00', 'x'.repeat(80)]) {
    const r = await s.call('GET', `/api/jobs/${bad}/log`);
    assert.equal(r.status, 404, bad);
    assert.equal(r.json.code, 'job_log_no_job', bad);
    assert.equal(r.json.error, gone.plain, bad);
    assert.equal(r.json.tech, gone.tech, bad);
    assert.ok(!JSON.stringify(r.json).includes(other), bad);
  }
  assert.ok(!JSON.stringify((await read(s, id)).json).includes(other), 'the job\'s own log is only job.log');
  assert.equal((await read(s, id)).json.text, 'this job\n');
});

test('the log is read only by the owner: no login is 401, a machine\'s token is 403, a person\'s token may read', async (t) => {
  const s = setup(); t.after(s.close);
  const id = jobWith(s, 'text\n');
  assert.equal((await s.read(await s.raw(`/api/jobs/${id}/log`))).status, 401);
  assert.equal((await s.withToken('vmt_' + 'a'.repeat(43), 'GET', `/api/jobs/${id}/log`)).status, 401, 'an unknown token');
  // A machine's own token belongs to the machine routes only.
  const joined = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code: createJoinCode(s.db).code, name: 'Second', cores: 2 } }));
  assert.equal(joined.status, 201);
  const token = joined.json.token as string;
  const refused = await s.withToken(token, 'GET', `/api/jobs/${id}/log`);
  assert.equal(refused.status, 403);
  assert.ok(!JSON.stringify(refused.json).includes('text\n'));
  const read1 = await s.withToken(await s.makeToken('read'), 'GET', `/api/jobs/${id}/log`);
  assert.equal(read1.status, 200); assert.equal(read1.json.text, 'text\n');
});

test('an app started with no data folder answers 503 with the code for a missing place for logs', async (t) => {
  const s = setup({ app: { dataDir: undefined } }); t.after(s.close);
  await s.login();
  const id = jobWith(s);
  const r = await read(s, id);
  const w = words('runner_log_no_place');
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'runner_log_no_place');
  assert.equal(r.json.error, w.plain);
  assert.equal(r.json.tech, w.tech);
});

test('the refusal codes of this route are listed, with two wordings that differ, and the shared one is listed once', () => {
  assert.deepEqual([...JOB_LOG_REFUSAL_CODES], ['job_log_no_job']);
  for (const code of JOB_LOG_REFUSAL_CODES) {
    const w = words(code);
    assert.ok(w.tech.trim() && w.plain.trim());
    assert.notEqual(w.tech, w.plain);
  }
  assert.ok((RUNNER_REFUSAL_CODES as readonly string[]).includes('runner_log_no_place'));
  assert.ok(!(JOB_LOG_REFUSAL_CODES as readonly string[]).includes('runner_log_no_place'));
});
