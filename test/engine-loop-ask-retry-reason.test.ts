// A loop that was asked to look around and got no answer says why it waits and, when that is known, until when.
// Driven through the real address, with the engine's claims on a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { all, clock, joinMachine, makeCtx } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

/** A Sunday. */
const at = (time: string) => Date.parse(`2026-12-20T${time}:00Z`);
const SLOTS = { free_engineer_slots: 2, free_test_slots: 0 };
const NO_DISK: FinishRequest = { result: { outcome: 'env_failed', detail: 'no disk' } };
const limit = (resets?: string): FinishRequest =>
  ({ result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit', ...(resets ? { resets_at: at(resets) } : {}) } } });
const ONE = [{ template: 'polish-auditor', count: 1 }];
const TWO = [...ONE, { template: 'security-auditor', count: 1 }];

async function world(t: TestContext, people = ONE) {
  const c = clock();
  c.now = at('12:00');
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const m = joinMachine(s.db, 'Laptop', c.now);
  s.db.prepare('UPDATE machines SET engineer_slots=2, last_seen_at=?').run(c.now);
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: m.machine_id });
  const project = made.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${project}/finish`)).status, 200);
  const added = await s.call('POST', `/api/projects/${project}/loops`, { name: 'Release check', job: 'check', wakes: 'on_ask', people });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const loop = added.json.id as string;
  assert.equal((await s.call('POST', `/api/project-loops/${loop}/start`)).status, 200);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code','[]',?)").run(c.now);
  s.db.prepare("UPDATE people SET provider_id='v1' WHERE loop_id=?").run(loop);
  assert.equal((await s.call('POST', `/api/project-loops/${loop}/ask`)).status, 200);

  const ctx = makeCtx(s.db, c);
  /** At `time`, claims the next look and ends it with `body`. */
  const look = (time: string, body: FinishRequest) => {
    c.now = at(time);
    s.db.prepare('UPDATE machines SET last_seen_at=?').run(c.now);
    const job = claimWork(ctx, m.machine_id, SLOTS);
    assert.ok(job, `a look was expected at ${time}`);
    c.tick(1);
    finishWork(ctx, m.machine_id, job.id, body);
  };
  const stored = () => ['loops', 'people', 'jobs', 'events', 'changes'].map((table) => all<Record<string, unknown>>(s.db, `SELECT * FROM ${table}`).map((row) => ({ ...row })));
  /** At `time`, the loop says that it tries again, with these params; reading writes nothing. */
  const says = async (time: string, params: Parameters<typeof words>[1]) => {
    c.now = at(time);
    const before = stored();
    const r = await s.call('GET', `/api/projects/${project}/loops`);
    assert.deepEqual(stored(), before);
    assert.deepEqual(r.json.loops.find((l: ProjectLoopEntry) => l.id === loop).reason, words('loop_check_ask_retry', params));
  };
  /** Adds an OpenAI-compatible provider, which is named by its own name. */
  const addNamed = (id: string, name: string) =>
    s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,'openai-compat',?,?,'[]',?)").run(id, name, `http://127.0.0.1:1111/${id}`, c.now);
  /** Everybody in the loop works with this provider from now on. */
  const move = (provider: string) => s.db.prepare('UPDATE people SET provider_id=? WHERE loop_id=?').run(provider, loop);
  return { look, says, addNamed, move };
}

test('a full disk gives the computer as the cause, and the time 30 minutes after the look began', async (t) => {
  const w = await world(t);
  w.look('13:00', NO_DISK);
  await w.says('13:10', { cause: 'machine', until: '13:30' });
});

test('after three failures in a row the next try is a day after the last', async (t) => {
  const w = await world(t);
  w.look('13:00', NO_DISK);
  w.look('13:30', NO_DISK);
  w.look('14:00', NO_DISK);
  await w.says('14:10', { cause: 'machine', until: '14:00 on Monday' });
});

test('a limit that ends after the wait gives its own end, one that ends before it gives the end of the wait', async (t) => {
  const long = await world(t);
  long.look('13:00', limit('15:00'));
  await long.says('13:10', { cause: 'limit', until: '15:00' });

  const short = await world(t);
  short.look('13:00', limit('13:10'));
  await short.says('13:05', { cause: 'limit', until: '13:30' });
  await short.says('13:20', { cause: 'limit', until: '13:30' });
});

test('while a limit without a known end is on no time is named', async (t) => {
  const w = await world(t);
  w.look('13:00', limit());
  await w.says('13:05', { cause: 'limit' });
  // The provider is no longer held, so the wait of the person is all that is left.
  await w.says('13:20', { cause: 'limit', until: '13:30' });
});

test('of two people the one who tries first is named', async (t) => {
  const machineFirst = await world(t, TWO);
  machineFirst.look('13:00', NO_DISK);
  machineFirst.look('13:05', limit('15:00'));
  await machineFirst.says('13:10', { cause: 'machine', until: '13:30' });

  const limitFirst = await world(t, TWO);
  limitFirst.look('13:00', limit('13:10'));
  limitFirst.look('13:20', NO_DISK);
  await limitFirst.says('13:25', { cause: 'limit', until: '13:30' });
});

test('a provider with a name of its own is named for the whole wait, also when its hold is over', async (t) => {
  const unknown = await world(t);
  unknown.addNamed('v2', 'Local model');
  unknown.move('v2');
  unknown.look('13:00', limit());
  await unknown.says('13:05', { cause: 'limit', provider: 'Local model' });
  await unknown.says('13:20', { cause: 'limit', provider: 'Local model', until: '13:30' });

  const short = await world(t);
  short.addNamed('v2', 'Local model');
  short.move('v2');
  short.look('13:00', limit('13:10'));
  await short.says('13:05', { cause: 'limit', provider: 'Local model', until: '13:30' });
  await short.says('13:20', { cause: 'limit', provider: 'Local model', until: '13:30' });
});

test('a person moved to another provider after a limit waits only for the usual wait, and the limit keeps its name', async (t) => {
  const w = await world(t);
  w.addNamed('v2', 'Local model');
  w.look('13:00', limit('15:00'));
  await w.says('13:05', { cause: 'limit', until: '15:00' });
  w.move('v2');
  await w.says('13:10', { cause: 'limit', until: '13:30' });

  const named = await world(t);
  named.addNamed('v2', 'Local model');
  named.addNamed('v3', 'Other model');
  named.move('v2');
  named.look('13:00', limit('15:00'));
  named.move('v3');
  await named.says('13:10', { cause: 'limit', provider: 'Local model', until: '13:30' });
});

test('both wordings differ, the plain one holds no code or raw date, and without params both are as before', () => {
  assert.deepEqual(words('loop_check_ask_retry'), {
    code: 'loop_check_ask_retry',
    tech: 'running · asked; waits before trying again after a look without an answer',
    plain: 'Running. You asked it to look around. The last try gave no answer, so it tries again later.',
  });
  assert.equal(words('loop_check_ask_retry', { cause: 'limit', provider: 'Local model', until: '15:00' }).plain,
    'Running. You asked it to look around. Local model has reached its usage limit, so the last try gave no answer. It tries again at 15:00.');
  assert.match(words('loop_check_ask_retry', { cause: 'limit', provider: 'claude-code' }).plain, /The AI plan has reached .* It tries again later\.$/);
  assert.match(words('loop_check_ask_retry', { cause: 'machine', until: '13:30' }).plain, /Something went wrong on the computer.* at 13:30\.$/);
  for (const cause of ['limit', 'machine']) {
    const said = words('loop_check_ask_retry', { cause, until: '13:30' });
    assert.notEqual(said.tech, said.plain);
    assert.doesNotMatch(said.plain, /loop_|_|env_failed|claude-code|\d{4}-\d\d/);
  }
});
