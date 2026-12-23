// The job logs have one place on the server, named by one file. The paths are written out here by hand on purpose.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJob } from '../server/engine/jobs.ts';
import { jobLogFile, jobLogFolder, logsFolder } from '../server/engine/log-folder.ts';
import { removeOldLogs } from '../server/engine/old-logs.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60_000;

test('the three paths are the folder of all logs, the job\'s folder and its log file', () => {
  const data = join('/', 'srv', 'data');
  assert.equal(logsFolder(data), '/srv/data/logs');
  assert.equal(jobLogFolder(data, 'j-1'), '/srv/data/logs/j-1');
  assert.equal(jobLogFile(data, 'j-1'), '/srv/data/logs/j-1/job.log');
});

test('text a machine sends lies in that file, is what the log answers, and the clean-up removes its folder', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const id = createJob(s.db, { kind: 'role', projectId: 'p1', machineId: m.machine_id }, T0);
  s.db.prepare("UPDATE jobs SET state='leased' WHERE id=?").run(id);

  const sent = await s.app.request(`/api/runner/jobs/${id}/log?offset=0`, {
    method: 'PUT', body: 'first line\nsecond line\n',
    headers: { authorization: `Bearer ${m.token}`, 'x-forwarded-for': '192.168.1.5', 'content-type': 'text/plain' },
  });
  assert.equal(sent.status, 200);
  const folder = join(s.dir, 'logs', id);
  assert.equal(readFileSync(join(folder, 'job.log'), 'utf8'), 'first line\nsecond line\n');
  const read = await s.call('GET', `/api/jobs/${id}/log`);
  assert.equal(read.status, 200);
  assert.equal(read.json.text, 'first line\nsecond line\n');

  s.db.prepare("UPDATE jobs SET state='done', ended_at=? WHERE id=?").run(T0, id);
  removeOldLogs(s.db, s.dir, T0 + 31 * DAY);
  assert.equal(existsSync(folder), false);
});

test('no other file of the server builds the path itself', () => {
  const server = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server');
  const naming = readdirSync(server, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && /(['"`])logs\1/.test(readFileSync(join(server, file), 'utf8')));
  assert.deepEqual(naming, [join('engine', 'log-folder.ts')]);
});
