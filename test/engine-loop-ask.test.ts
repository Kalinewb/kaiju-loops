// A loop that looks around 'only when you ask' can be asked (POST /api/project-loops/:id/ask): each of its people then looks
// once. Driven through the real address, with the engine's claims on a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { claimWork } from '../server/engine/claim.ts';
import { LOOK_JOBS, LOOK_OVERDUE_MS, dueLookers } from '../server/engine/look-job.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';
import type { ClaimedJob, FinishRequest, JobPayload } from '../shared/runner-api.ts';
import { all, clock, joinMachine, makeCtx, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOTS = { free_engineer_slots: 2, free_test_slots: 0 };
const EMPTY: FinishRequest = { result: { outcome: 'ok', answer: { findings_found: [] } } };
const LIMIT: FinishRequest = { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' } } };
const NO_DISK: FinishRequest = { result: { outcome: 'env_failed', detail: 'no disk' } };
const TWO = [{ template: 'polish-auditor', count: 1 }, { template: 'security-auditor', count: 1 }];

async function world(t: TestContext, o: { wakes?: string; people?: { template: string; count: number }[]; start?: boolean } = {}) {
  const c = clock();
  c.now = Date.parse('2026-12-20T12:00:00Z'); // a fixed noon
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const m = joinMachine(s.db, 'Laptop', c.now);
  s.db.prepare('UPDATE machines SET engineer_slots=2, last_seen_at=?').run(c.now);
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: m.machine_id });
  assert.equal(made.status, 201);
  const project = made.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${project}/finish`)).status, 200);
  const added = await s.call('POST', `/api/projects/${project}/loops`, { name: 'Release check', job: 'check', wakes: o.wakes ?? 'on_ask', people: o.people ?? TWO });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const loop = added.json.id as string;
  const start = async () => assert.equal((await s.call('POST', `/api/project-loops/${loop}/start`)).status, 200);
  const stop = async () => assert.equal((await s.call('POST', `/api/project-loops/${loop}/stop`)).status, 200);
  if (o.start !== false) await start();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code','[]',?)").run(c.now);
  s.db.prepare("UPDATE people SET provider_id='v1' WHERE loop_id=?").run(loop);

  const ctx = makeCtx(s.db, c);
  const ids = all<{ id: string }>(s.db, 'SELECT id FROM people WHERE loop_id=? ORDER BY sort, rowid', loop).map((p) => p.id);
  const claim = () => { s.db.prepare('UPDATE machines SET last_seen_at=?').run(c.now); return claimWork(ctx, m.machine_id, SLOTS); };
  const finish = (job: ClaimedJob, body: FinishRequest = EMPTY) => { c.tick(1); finishWork(ctx, m.machine_id, job.id, body); c.tick(1); };
  /** Claims the next look, ends it with `body` and says who looked. */
  const look = (body: FinishRequest = EMPTY) => {
    const job = claim();
    const who = looker(job);
    assert.ok(who, 'a look was expected');
    finish(job!, body);
    return who;
  };
  const due = () => dueLookers(s.db, project, c.now).map((p) => p.id);
  const lookJobs = () => all(s.db, `SELECT id FROM jobs WHERE ${LOOK_JOBS}`).length;
  const lines = () => all(s.db, "SELECT id FROM changes WHERE table_name='project_loops' AND row_id=?", loop).length;
  const stored = () => ['loops', 'people', 'jobs', 'tasks', 'phases', 'events', 'changes', 'limit_samples']
    .map((table) => all<Record<string, unknown>>(s.db, `SELECT * FROM ${table}`).map((row) => ({ ...row })));
  /** The loop as listed, having written nothing. */
  const read = async () => {
    const before = stored();
    const r = await s.call('GET', `/api/projects/${project}/loops`);
    assert.equal(r.status, 200);
    assert.deepEqual(stored(), before, 'reading a loop wrote something');
    return r.json.loops.find((l: ProjectLoopEntry) => l.id === loop) as ProjectLoopEntry;
  };
  /** What the list says: whether an ask is open, and the loop's reason. */
  const says = async (asked: boolean, code: Parameters<typeof words>[0], params?: Parameters<typeof words>[1]) => {
    const l = await read();
    assert.deepEqual([l.asked, l.reason], [asked, words(code, params)]);
  };
  const press = () => s.call('POST', `/api/project-loops/${loop}/ask`);
  /** Presses "ask", which must be taken, and gives the undo line's id (null when nothing changed). */
  const ask = async () => {
    c.tick(1);
    const r = await press();
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.id, loop);
    c.tick(1);
    return r.headers.get('x-change-id');
  };
  return { ...s, c, project, loop, ids, start, stop, claim, finish, look, due, lookJobs, lines, read, says, press, ask };
}

/** Who a claimed job asks to look around; null for anything else. */
function looker(job: ClaimedJob | null): string | null {
  const p = job?.payload as JobPayload | undefined;
  return p?.kind === 'role' && p.role_name === 'look' ? p.person_id : null;
}

test('nobody looks without an ask; after one, each of two people looks exactly once, one after the other', async (t) => {
  const w = await world(t);
  assert.equal(w.ids.length, 2);
  w.c.tick(30 * DAY);
  assert.equal(w.claim(), null);
  await w.says(false, 'loop_check_on_ask');

  assert.ok(await w.ask(), 'the ask leaves a line to undo');
  await w.says(true, 'loop_check_asked');
  const first = w.claim();
  assert.ok(looker(first));
  assert.equal(w.claim(), null, 'one look at a time for a project');
  await w.says(true, 'loop_check_looking');
  w.finish(first!);
  await w.says(true, 'loop_check_asked');
  const second = w.look();
  assert.deepEqual([looker(first), second].sort(), [...w.ids].sort());
  await w.says(false, 'loop_check_on_ask');
  w.c.tick(DAY);
  assert.equal(w.claim(), null);
  assert.deepEqual(w.due(), []);
  assert.equal(w.lookJobs(), 2);
});

test('an ask counts when nothing was merged and the last look found nothing', async (t) => {
  const w = await world(t, { people: [TWO[0]!] });
  await w.ask();
  w.look();
  assert.equal(w.claim(), null);
  await w.ask();
  assert.equal(w.look(), w.ids[0]);
  assert.equal(one<{ n: number }>(w.db, 'SELECT count(*) AS n FROM tasks WHERE merged_at IS NOT NULL').n, 0);
  assert.equal(w.lookJobs(), 2);
});

test('a second press while somebody still has to look adds nothing; after both have looked it gives each one more', async (t) => {
  const w = await world(t);
  await w.ask();
  const lines = w.lines();
  const at = () => one<{ asked_at: number }>(w.db, 'SELECT asked_at FROM loops WHERE id=?', w.loop).asked_at;
  const asked = at();
  assert.equal(await w.ask(), null);
  const first = w.claim()!;
  assert.equal(await w.ask(), null, 'while a look is open');
  w.finish(first);
  assert.equal(await w.ask(), null, 'while one of two still has to look');
  assert.deepEqual([w.lines(), at()], [lines, asked]);
  w.look();
  assert.equal(w.claim(), null);
  assert.equal(w.lookJobs(), 2);

  assert.ok(await w.ask());
  assert.equal(w.lines(), lines + 1);
  assert.deepEqual([w.look(), w.look()].sort(), [...w.ids].sort());
  assert.equal(w.claim(), null);
  assert.equal(w.lookJobs(), 4);
});

test('Undo of an ask before anybody started means that nobody looks, and Undo of that brings the ask back', async (t) => {
  const w = await world(t);
  const line = await w.ask();
  const undone = await w.call('POST', `/api/undo/${line}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(w.claim(), null);
  await w.says(false, 'loop_check_on_ask');
  assert.equal((await w.call('POST', `/api/undo/${undone.json.changeId}`)).status, 200);
  await w.says(true, 'loop_check_asked');
  w.look();
  w.look();
});

test('Undo of an ask lets the look under way go on, and nobody who has not started looks', async (t) => {
  const w = await world(t);
  const line = await w.ask();
  const first = w.claim()!;
  assert.equal((await w.call('POST', `/api/undo/${line}`)).status, 200);
  w.finish(first);
  assert.equal(one<{ state: string }>(w.db, 'SELECT state FROM jobs WHERE id=?', first.id).state, 'done');
  assert.equal(w.claim(), null);
  await w.says(false, 'loop_check_on_ask');
});

test('a look that ended with a usage limit or a failure of the machine is tried again after the wait, until an answer came', async (t) => {
  for (const failure of [LIMIT, NO_DISK, { error: 'the machine fell over' } satisfies FinishRequest]) {
    const w = await world(t, { people: [TWO[0]!] });
    await w.ask();
    const made = w.c.now;
    w.look(failure);
    // A usage limit also holds the provider; what is pinned here is the wait of the person.
    w.db.prepare("DELETE FROM limit_samples").run();
    w.c.now = made + 30 * MINUTE - 1;
    assert.deepEqual(w.due(), [], JSON.stringify(failure));
    // TZ is UTC and the look began at about noon, so the next try is at half past.
    await w.says(true, 'loop_check_ask_retry', { cause: failure === LIMIT ? 'limit' : 'machine', until: '12:31' });
    assert.equal(await w.ask(), null, 'still to be looked at, so asking again adds nothing');
    w.c.now = made + 30 * MINUTE;
    assert.deepEqual(w.due(), w.ids, JSON.stringify(failure));
  }

  const w = await world(t, { people: [TWO[0]!] });
  await w.ask();
  w.look(NO_DISK);
  w.c.tick(30 * MINUTE);
  w.look(NO_DISK);
  w.c.tick(30 * MINUTE);
  const third = w.c.now;
  w.look(NO_DISK);
  w.c.now = third + DAY - 1;
  assert.deepEqual(w.due(), [], 'after run after run failed the wait is a day');
  w.c.now = third + DAY;
  w.look();
  await w.says(false, 'loop_check_on_ask');
  w.c.tick(2 * DAY);
  assert.equal(w.claim(), null);
  assert.equal(w.lookJobs(), 4);
});

test('an unusable answer is an answer, so the ask is over', async (t) => {
  const w = await world(t, { people: [TWO[0]!] });
  await w.ask();
  w.look({ result: { outcome: 'error', detail: 'no form' } });
  w.c.tick(2 * DAY);
  assert.equal(w.claim(), null);
  await w.says(false, 'loop_check_on_ask');
});

test('the address refuses a loop with another moment, a paused one, one without anybody who can look, and an unknown id', async (t) => {
  const refused = async (w: Awaited<ReturnType<typeof world>>, status: number, code: Parameters<typeof words>[0], id = w.loop) => {
    const before = w.lines();
    const r = await w.call('POST', `/api/project-loops/${id}/ask`);
    assert.equal(r.status, status, JSON.stringify(r.json));
    const said = words(code);
    assert.ok(said.tech && said.plain && said.tech !== said.plain);
    assert.deepEqual([r.json.code, r.json.tech, r.json.error], [code, said.tech, said.plain]);
    assert.equal(r.headers.get('x-change-id'), null);
    assert.equal(w.lines(), before);
    assert.equal(all(w.db, 'SELECT id FROM loops WHERE asked_at IS NOT NULL').length, 0);
  };
  const daily = await world(t, { wakes: 'daily' });
  await refused(daily, 409, 'loop_ask_moment');
  await refused(daily, 409, 'loop_ask_moment', daily.project); // the Build loop
  assert.equal((await daily.read()).asked, false);

  const paused = await world(t, { start: false });
  await refused(paused, 409, 'loop_ask_paused');

  const empty = await world(t, { people: [] });
  await refused(empty, 409, 'loop_ask_nobody');
  await empty.says(false, 'loop_check_nobody');

  await refused(empty, 404, 'loop_gone', 'nothing-here');
});

test('a read token may not ask, an operate token may', async (t) => {
  const w = await world(t);
  const [readToken, operateToken] = [await w.makeToken('read'), await w.makeToken('operate')];
  const refused = await w.withToken(readToken, 'POST', `/api/project-loops/${w.loop}/ask`);
  assert.equal(refused.status, 403);
  await w.says(false, 'loop_check_on_ask');
  const operate = await w.withToken(operateToken, 'POST', `/api/project-loops/${w.loop}/ask`);
  assert.equal(operate.status, 200, JSON.stringify(operate.json));
  assert.equal(operate.json.asked, true);
});

test('a paused loop that was asked before does not look; after Start it does', async (t) => {
  const w = await world(t);
  await w.ask();
  await w.stop();
  w.c.tick(DAY);
  assert.deepEqual(w.due(), []);
  assert.equal(w.claim(), null);
  await w.says(true, 'loop_stopped_owner');
  await w.start();
  await w.says(true, 'loop_check_asked');
  w.look();
  w.look();
  await w.says(false, 'loop_check_on_ask');
});

test('an ask that waited for more than 12 hours counts as overdue, a fresh one does not', async (t) => {
  const w = await world(t, { people: [TWO[0]!] });
  w.c.tick(DAY);
  await w.ask();
  const overdue = () => dueLookers(w.db, w.project, w.c.now).map((p) => p.check.overdue);
  assert.deepEqual(overdue(), [false]);
  w.c.tick(LOOK_OVERDUE_MS + HOUR);
  assert.deepEqual(overdue(), [true]);
});
