import test from 'node:test';
import assert from 'node:assert/strict';
import { JOIN_CODE_MS, createJoinCode, hello, heartbeat, machineOfToken, registerMachine, spendJoinCode } from '../server/engine/machines.ts';
import { ApiTokens } from '../server/auth.ts';
import { claimWork } from '../server/engine/claim.ts';
import { parseHello } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, all, clock, makeCtx, one, joinMachine, seedProject } from './helpers/engine.ts';

test('a join code works once', (t) => {
  const s = setup(); t.after(s.close);
  const { code } = createJoinCode(s.db, T0);
  assert.match(code, /^vmj_[A-Za-z0-9_-]{30,}$/);
  assert.equal(spendJoinCode(s.db, code, T0 + 1000), true);
  assert.equal(spendJoinCode(s.db, code, T0 + 2000), false, 'the second time it is spent');
});

test('a join code is good for 10 minutes and not a moment longer, and an expired code is spent too', (t) => {
  const s = setup(); t.after(s.close);
  assert.equal(JOIN_CODE_MS, 600_000);
  const a = createJoinCode(s.db, T0).code, b = createJoinCode(s.db, T0).code;
  assert.equal(spendJoinCode(s.db, a, T0 + JOIN_CODE_MS), true, 'at the very end it still works');
  assert.equal(spendJoinCode(s.db, b, T0 + JOIN_CODE_MS + 1), false);
  assert.equal(spendJoinCode(s.db, b, T0), false, 'and it was spent by trying');
  assert.equal(spendJoinCode(s.db, 'vmj_notacode', T0), false);
  assert.equal(spendJoinCode(s.db, '', T0), false);
});

test('only a hash of the code is kept, and old codes are swept away when a new one is made', (t) => {
  const s = setup(); t.after(s.close);
  const { code } = createJoinCode(s.db, T0);
  assert.ok(!JSON.stringify(all(s.db, 'SELECT * FROM settings')).includes(code));
  assert.equal(all(s.db, "SELECT 1 FROM settings WHERE key LIKE 'join-code:%'").length, 1);
  createJoinCode(s.db, T0 + 2 * JOIN_CODE_MS);
  assert.equal(all(s.db, "SELECT 1 FROM settings WHERE key LIKE 'join-code:%'").length, 1, 'the expired one is gone');
});

test('joining makes a machine and its token, kept only as a hash, and only a runner token', (t) => {
  const s = setup(); t.after(s.close);
  const made = registerMachine(s.db, { code: 'x', name: 'Studio', cores: 8, mem_mb: 16000, os: 'linux', version: '1' }, T0);
  assert.match(made.token, /^vmr_/);
  const m = one<any>(s.db, 'SELECT * FROM machines');
  assert.equal(m.id, made.machine_id); assert.equal(m.name, 'Studio'); assert.equal(m.cores, 8); assert.equal(m.state, 'offline');
  const verified = new ApiTokens(s.db).verify(made.token)!;
  assert.equal(verified.scope, 'runner');
  assert.equal(machineOfToken(s.db, verified.id), made.machine_id);
  assert.ok(!JSON.stringify(all(s.db, 'SELECT * FROM api_tokens')).includes(made.token));
  assert.equal(new ApiTokens(s.db).list().length, 0, 'a machine\'s token is not listed with people\'s');
});

test('hello saves the machine facts and the providers, and answers which jobs to go on with', (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db); seedProject(s.db, m.machine_id);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('pv1','claude-code','Claude',?)").run(T0);
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  c.tick(30_000);
  const req = parseHello({
    version: '1.2', os: 'linux', cores: 12, mem_mb: 32000, labels: ['screen'],
    providers: [{ kind: 'claude-code', ok: true, tech: 'claude 2.1 logged in', plain: 'Claude is connected.' }, { kind: 'fake', ok: true, tech: 'x', plain: 'y' }],
    in_flight: [{ job_id: job.id }, { job_id: 'gone' }],
  });
  assert.ok(req.ok);
  const { response, stateChanged } = hello(s.db, m.machine_id, req.value, c.now, 120_000);
  assert.deepEqual(response.resume, [job.id]); assert.deepEqual(response.discard, ['gone']);
  assert.equal(response.heartbeat_s, 15); assert.equal(response.lease_s, 120);
  assert.equal(stateChanged, false, 'it was running already');
  const row = one<any>(s.db, 'SELECT * FROM machines');
  assert.equal(row.cores, 12); assert.equal(row.version, '1.2'); assert.equal(row.state, 'running'); assert.deepEqual(JSON.parse(row.labels), ['screen']);
  assert.equal(one<any>(s.db, 'SELECT note_plain, ok FROM machine_providers').note_plain, 'Claude is connected.');
  assert.equal(one<any>(s.db, 'SELECT lease_until FROM jobs WHERE id=?', job.id).lease_until, c.now + 120_000, 'a resumed job\'s lease is extended');
  // A job that was lost is not resumed.
  s.db.prepare("UPDATE jobs SET state='lost' WHERE id=?").run(job.id);
  assert.deepEqual(hello(s.db, m.machine_id, req.value, c.now, 120_000).response.discard.sort(), ['gone', job.id].sort());
});

test('a heartbeat extends the leases it names, stops what is not its own, and keeps the machine state', (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db); seedProject(s.db, m.machine_id);
  const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  c.tick(15_000);
  const beat = heartbeat(s.db, m.machine_id, [job.id, 'unknown'], c.now, 120_000);
  assert.deepEqual(beat.commands.map((x) => x.job_id), ['unknown']); assert.equal(beat.commands[0].type, 'stop');
  assert.equal(one<any>(s.db, 'SELECT lease_until FROM jobs').lease_until, c.now + 120_000);
  assert.equal(one<any>(s.db, 'SELECT last_seen_at FROM machines').last_seen_at, c.now);
  s.db.prepare("UPDATE jobs SET state='done'").run();
  const idle = heartbeat(s.db, m.machine_id, [], c.now, 120_000);
  assert.equal(idle.stateChanged, true); assert.equal(one<any>(s.db, 'SELECT state FROM machines').state, 'ready');
});

test('bad machine facts and bad ids are refused, never stored', () => {
  assert.equal(parseHello({ in_flight: [{ job_id: '../etc' }] }).ok, false);
  assert.equal(parseHello({ providers: [{ kind: 'x' }] }).ok, false);
  assert.equal(parseHello('nope').ok, false);
  assert.equal(parseHello({}).ok, true);
});
