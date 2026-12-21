import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';
import { readFileSync } from 'node:fs';
import { joinMachine, seedProject } from './helpers/engine.ts';

test('the list shows machines by name with their states in both wordings, their projects, and no secret', async (t) => {
  const s = setup(); t.after(s.close);
  const b = joinMachine(s.db, 'Studio'), a = joinMachine(s.db, 'Attic');
  s.db.prepare("UPDATE machines SET cores=8, mem_mb=16384, state='running', last_seen_at=5 WHERE id=?").run(b.machine_id);
  s.db.prepare("UPDATE machines SET state='asleep' WHERE id=?").run(a.machine_id);
  seedProject(s.db, b.machine_id);
  await s.login();
  const r = await s.call('GET', '/api/machines');
  assert.equal(r.status, 200);
  const m = r.json.machines;
  assert.deepEqual(m.map((x: any) => x.name), ['Attic', 'Studio']);
  assert.equal(m[0].state, 'asleep'); assert.equal(m[0].status.code, 'machine_asleep');
  assert.equal(m[0].status.tech, 'asleep'); assert.ok(m[0].status.plain.length > 5);
  assert.equal(m[0].detail, null); assert.deepEqual(m[0].runs, []);
  assert.equal(m[1].status.code, 'machine_running'); assert.equal(m[1].status.plain, 'Working on a task.');
  assert.equal(m[1].detail, '8 cores, 16 GB'); assert.equal(m[1].lastSeenAt, 5);
  assert.equal(m[1].runs.length, 1);
  const text = JSON.stringify(r.json);
  assert.doesNotMatch(text, /vmr_|vmj_|hash|token/i);
  assert.ok(!text.includes(b.token));
});

test('a read token may list; an operate token is refused the join code; a full token and the owner get it', async (t) => {
  const s = setup(); t.after(s.close);
  const read = await s.makeToken('read'), operate = await s.makeToken('operate'), full = await s.makeToken('full');
  assert.equal((await s.withToken(read, 'GET', '/api/machines')).status, 200);
  assert.equal((await s.withToken(read, 'POST', '/api/machines/join-code')).status, 403);
  const no = await s.withToken(operate, 'POST', '/api/machines/join-code');
  assert.equal(no.status, 403); assert.ok(no.json.error);
  assert.equal((await s.withToken(operate, 'GET', '/api/machines')).status, 200);
  assert.equal((await s.withToken(full, 'POST', '/api/machines/join-code')).status, 201);
  assert.equal((await s.call('POST', '/api/machines/join-code')).status, 201);
});

test('the code joins one machine through the runner route, once; it is stored only as a hash', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/machines/join-code');
  assert.equal(r.status, 201);
  const { code, expiresAt, note } = r.json;
  assert.match(code, /^vmj_/);
  assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 10 * 60_000);
  assert.equal(note, 'Run this on the computer you want to add. It works once, for 10 minutes.');
  const rows = s.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  assert.ok(rows.some((x) => x.key.startsWith('join-code:')), 'the hash is kept');
  assert.ok(!JSON.stringify(rows).includes(code), 'the code itself is kept nowhere in settings');
  assert.equal((s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n, 0, 'no undo line');
  const join = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name: 'Second' } }));
  assert.equal(join.status, 201);
  assert.equal((await s.read(await s.raw('/api/runner/join', { method: 'POST', body: { code, name: 'Third' } }))).status, 401);
  const list = await s.call('GET', '/api/machines');
  assert.deepEqual(list.json.machines.map((x: any) => x.name), ['Second']);
});

test('the command holds the code and the address the request came to, https from x-forwarded-proto', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const http = await s.call('POST', '/api/machines/join-code', undefined, { host: 'vibmngr.lan:8080' });
  assert.equal(http.json.command, `curl -fsSL http://vibmngr.lan:8080/install-runner.sh | VIBMNGR_JOIN_CODE=${http.json.code} VIBMNGR_SERVER=http://vibmngr.lan:8080 bash`);
  const https = await s.call('POST', '/api/machines/join-code', undefined, { host: 'loops.example.com', 'x-forwarded-proto': 'https' });
  assert.equal(https.json.command, `curl -fsSL https://loops.example.com/install-runner.sh | VIBMNGR_JOIN_CODE=${https.json.code} VIBMNGR_SERVER=https://loops.example.com bash`);
});

test('without a login or token both answer 401', async (t) => {
  const s = setup(); t.after(s.close);
  assert.equal((await s.read(await s.raw('/api/machines'))).status, 401);
  assert.equal((await s.read(await s.raw('/api/machines/join-code', { method: 'POST' }))).status, 401);
});

test('the line keeps the code out of the arguments and uses names the installer reads', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/machines/join-code', undefined, { host: 'vibmngr.lan:8080' });
  const { code, command } = r.json;
  assert.ok(!command.includes('--join'));
  assert.equal(command.split(code).length, 2, 'the code appears once');
  assert.ok(command.indexOf(code) === command.indexOf('VIBMNGR_JOIN_CODE=') + 'VIBMNGR_JOIN_CODE='.length, 'only after VIBMNGR_JOIN_CODE=');
  assert.equal(command.replace(code, ''), 'curl -fsSL http://vibmngr.lan:8080/install-runner.sh | VIBMNGR_JOIN_CODE= VIBMNGR_SERVER=http://vibmngr.lan:8080 bash');
  const script = readFileSync(new URL('../install/runner-install.sh', import.meta.url), 'utf8');
  for (const name of command.match(/\bVIBMNGR_[A-Z_]+(?==)/g) ?? []) assert.ok(script.includes('${' + name), `${name} is read by the installer`);
  assert.deepEqual(command.match(/\bVIBMNGR_[A-Z_]+(?==)/g), ['VIBMNGR_JOIN_CODE', 'VIBMNGR_SERVER']);
});
