// An ask to look around covers the people who work in the loop when it is made. Somebody who joins or is switched on later
// waits for the next ask, and a change of the loop's moment drops the ask. Driven through the real addresses, with the
// engine's claims on a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { claimWork } from '../server/engine/claim.ts';
import { askedLookers, dueLookers } from '../server/engine/look-job.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';
import type { JobPayload } from '../shared/runner-api.ts';
import { all, clock, joinMachine, makeCtx, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 2, free_test_slots: 0 };
const ONE = [{ template: 'polish-auditor', count: 1 }];
const TWO = [...ONE, { template: 'security-auditor', count: 1 }];

async function world(t: TestContext, o: { wakes?: string; people?: { template: string; count: number }[] } = {}) {
  const c = clock();
  c.now = Date.parse('2026-12-20T12:00:00Z');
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
  const added = await s.call('POST', `/api/projects/${project}/loops`, { name: 'Release check', job: 'check', wakes: o.wakes ?? 'on_ask', people: o.people ?? ONE });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const loop = added.json.id as string;
  assert.equal((await s.call('POST', `/api/project-loops/${loop}/start`)).status, 200);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code','[]',?)").run(c.now);
  const provide = () => s.db.prepare("UPDATE people SET provider_id='v1' WHERE loop_id=?").run(loop);
  provide();
  const ctx = makeCtx(s.db, c);

  const ids = () => all<{ id: string }>(s.db, 'SELECT id FROM people WHERE loop_id=? ORDER BY sort, rowid', loop).map((p) => p.id);
  /** Claims the next look, answers it and says who looked; null when there is none. */
  const look = () => {
    c.tick(1);
    s.db.prepare('UPDATE machines SET last_seen_at=?').run(c.now);
    const job = claimWork(ctx, m.machine_id, SLOTS);
    if (!job) return null;
    const p = job.payload as JobPayload;
    assert.ok(p.kind === 'role' && p.role_name === 'look', 'only looks were expected');
    c.tick(1);
    finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'ok', answer: { findings_found: [] } } });
    return p.person_id;
  };
  /** Looks until there is nothing left to do; says who looked, in order of the people. */
  const lookAll = () => {
    const who: string[] = [];
    for (let id = look(); id !== null; id = look()) {
      who.push(id);
      assert.ok(who.length < 10, 'the looks do not end');
    }
    return who.sort((a, b) => ids().indexOf(a) - ids().indexOf(b));
  };
  const due = () => dueLookers(s.db, project, c.now).map((p) => p.id);
  /** Sends a request that must be taken, and gives its undo line. */
  const send = async (method: string, path: string, body?: unknown) => {
    c.tick(1);
    const r = await s.call(method, path, body);
    assert.ok(r.status < 300, `${method} ${path}: ${JSON.stringify(r.json)}`);
    c.tick(1);
    return r.headers.get('x-change-id');
  };
  const ask = () => send('POST', `/api/project-loops/${loop}/ask`);
  const change = (body: Record<string, unknown>) => send('PATCH', `/api/project-loops/${loop}`, body);
  const working = (id: string, on: boolean) => send('PATCH', `/api/people/${id}`, { working: on });
  const undo = async (line: string | null) => {
    assert.ok(line, 'a line to undo was expected');
    c.tick(1);
    const r = await s.call('POST', `/api/undo/${line}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  /** Adds the second job to the loop and gives the new person's id. */
  const join = async () => {
    const before = ids();
    await change({ people: TWO });
    provide();
    const added = ids().filter((id) => !before.includes(id));
    assert.equal(added.length, 1);
    return added[0]!;
  };
  const stored = () => ({ ...one<{ asked_at: number | null; asked_people: string | null }>(s.db, 'SELECT asked_at, asked_people FROM loops WHERE id=?', loop) });
  /** Whether the list says an ask is open, and the loop's reason. */
  const says = async (asked: boolean, code: Parameters<typeof words>[0]) => {
    const r = await s.call('GET', `/api/projects/${project}/loops`);
    const l = r.json.loops.find((x: ProjectLoopEntry) => x.id === loop) as ProjectLoopEntry;
    assert.deepEqual([l.asked, l.reason], [asked, words(code)]);
  };
  return { ...s, c, project, loop, ids, look, lookAll, due, send, ask, change, working, undo, join, stored, says };
}

test('a person added after the ask does not look, and does after a new one', async (t) => {
  const w = await world(t);
  const [first] = w.ids();
  await w.ask();
  const late = await w.join();
  assert.deepEqual(w.due(), [first]);
  assert.equal(await w.ask(), null, 'somebody the ask covers still has to look');
  assert.deepEqual(w.lookAll(), [first]);
  assert.deepEqual(w.due(), []);
  await w.says(false, 'loop_check_on_ask');

  assert.ok(await w.ask());
  assert.deepEqual(JSON.parse(w.stored().asked_people!), [first, late]);
  assert.deepEqual(w.lookAll(), [first, late]);
});

test('a person who was switched off at the ask and is switched on later does not look, and does after a new one', async (t) => {
  const w = await world(t, { people: TWO });
  const [first, off] = w.ids();
  await w.working(off!, false);
  await w.ask();
  await w.working(off!, true);
  assert.deepEqual(w.lookAll(), [first]);
  await w.says(false, 'loop_check_on_ask');
  await w.working(off!, false);
  await w.working(off!, true);
  assert.deepEqual(w.due(), []);

  await w.ask();
  assert.deepEqual(w.lookAll(), [first, off]);
});

test('a person the ask covers does not hold it open while switched off, and looks once when switched on again', async (t) => {
  const w = await world(t, { people: TWO });
  const [first, second] = w.ids();
  await w.ask();
  await w.working(second!, false);
  assert.deepEqual(w.lookAll(), [first]);
  await w.says(false, 'loop_check_on_ask');
  await w.working(second!, true);
  await w.says(true, 'loop_check_asked');
  assert.deepEqual(w.lookAll(), [second]);
  await w.says(false, 'loop_check_on_ask');
});

test('the ask is over when the only covered person still to look is removed', async (t) => {
  const w = await world(t);
  const [first] = w.ids();
  // The second person is added before the ask, so that Undo of adding them removes them afterwards.
  const added = await w.change({ people: TWO });
  const [, second] = w.ids();
  await w.ask();
  assert.equal(w.look(), first);
  await w.says(true, 'loop_check_asked');
  await w.undo(added);
  assert.deepEqual(w.ids(), [first]);
  assert.ok(w.stored().asked_people!.includes(second!), 'the list still names them');
  await w.says(false, 'loop_check_on_ask');
  assert.deepEqual(w.lookAll(), []);
  assert.ok(await w.ask(), 'nobody holds the old ask open');
});

test('a change of the moment drops the ask, changing back does not bring it back, and Undo does', async (t) => {
  const w = await world(t);
  const [first] = w.ids();
  await w.ask();
  const asked = w.stored();
  assert.ok(asked.asked_at && asked.asked_people);

  const away = await w.change({ wakes: 'daily' });
  assert.deepEqual(w.stored(), { asked_at: null, asked_people: null });
  const back = await w.change({ wakes: 'on_ask' });
  assert.deepEqual(w.stored(), { asked_at: null, asked_people: null });
  assert.deepEqual(w.due(), []);
  await w.says(false, 'loop_check_on_ask');

  await w.undo(back);
  const redo = await w.undo(away);
  assert.deepEqual(w.stored(), asked);
  await w.says(true, 'loop_check_asked');
  await w.undo(redo);
  assert.deepEqual(w.stored(), { asked_at: null, asked_people: null });
  await w.change({ wakes: 'on_ask' });
  assert.deepEqual(w.due(), []);

  await w.ask();
  assert.deepEqual(w.lookAll(), [first]);
});

test('a change of the job away from checking drops the ask, and Undo brings it back', async (t) => {
  const w = await world(t);
  await w.ask();
  const asked = w.stored();
  await w.send('POST', `/api/project-loops/${w.loop}/stop`);
  const line = await w.change({ job: 'maintain', people: [] });
  assert.deepEqual(w.stored(), { asked_at: null, asked_people: null });
  await w.undo(line);
  assert.deepEqual(w.stored(), asked);
});

test('an ask left stored by taking back the change to "when you ask" is not revived by choosing it again', async (t) => {
  const w = await world(t, { wakes: 'daily' });
  w.lookAll(); // the daily look
  const chosen = await w.change({ wakes: 'on_ask' });
  await w.ask();
  await w.undo(chosen);
  await w.change({ wakes: 'on_ask' });
  assert.deepEqual(w.stored(), { asked_at: null, asked_people: null });
  assert.deepEqual(w.due(), []);
});

test('a change that keeps the moment keeps the ask', async (t) => {
  const w = await world(t);
  await w.ask();
  const asked = w.stored();
  await w.change({ name: 'Before a release' });
  assert.deepEqual(w.stored(), asked);
});

test('Undo of an ask and Undo of that restore the time and the people', async (t) => {
  const w = await world(t, { people: TWO });
  await w.ask();
  w.lookAll();
  const earlier = w.stored();
  await w.working(w.ids()[1]!, false);
  const line = await w.ask();
  const later = w.stored();
  assert.notEqual(later.asked_at, earlier.asked_at);
  assert.notEqual(later.asked_people, earlier.asked_people);

  const undone = await w.undo(line);
  assert.deepEqual(w.stored(), earlier);
  await w.undo(undone);
  assert.deepEqual(w.stored(), later);
});

test('a list that cannot be read covers nobody', async (t) => {
  const w = await world(t);
  await w.ask();
  for (const damaged of ['{}', '"x"', 'null', '7', '[7,null]']) {
    w.db.prepare('UPDATE loops SET asked_people=? WHERE id=?').run(damaged, w.loop);
    assert.deepEqual(w.due(), [], damaged);
    await w.says(false, 'loop_check_on_ask');
  }
  assert.ok(await w.ask(), 'asking again writes a good list');
  assert.deepEqual(w.lookAll(), w.ids());
});

test('an upgrade from schema 15 keeps an open ask for the people then working, and nothing where there was none', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, 15);
  db.exec(`
    INSERT INTO projects (id, key, name, created_at) VALUES ('p1', 'N', 'Notch', 0);
    INSERT INTO loops (id, project_id, state) VALUES ('p1', 'p1', 'running');
    INSERT INTO loops (id, project_id, name, job, state, wakes, sort, asked_at) VALUES
      ('asked', 'p1', 'A', 'check', 'running', 'on_ask', 1, 5000),
      ('never', 'p1', 'B', 'check', 'running', 'on_ask', 2, NULL),
      ('moved', 'p1', 'C', 'check', 'running', 'daily', 3, 5000),
      ('empty', 'p1', 'D', 'check', 'running', 'on_ask', 4, 5000);
    INSERT INTO people (id, project_id, template, name, may, working, loop_id) VALUES
      ('one', 'p1', 'polish-auditor', 'Ada', 'tasks', 1, 'asked'),
      ('two', 'p1', 'security-auditor', 'Bo', 'tasks', 1, 'asked'),
      ('off', 'p1', 'polish-auditor', 'Cy', 'tasks', 0, 'asked'),
      ('other', 'p1', 'polish-auditor', 'Di', 'tasks', 1, 'never'),
      ('daily', 'p1', 'polish-auditor', 'Ed', 'tasks', 1, 'moved');
  `);
  migrate(db);
  const list = (id: string) => {
    const r = db.prepare('SELECT asked_at, asked_people FROM loops WHERE id=?').get(id) as { asked_at: number | null; asked_people: string | null };
    return [r.asked_at, r.asked_people === null ? null : (JSON.parse(r.asked_people) as string[]).sort()];
  };
  assert.deepEqual(list('asked'), [5000, ['one', 'two']]);
  assert.deepEqual(list('never'), [null, null]);
  assert.deepEqual(list('moved'), [5000, null]);
  assert.deepEqual(list('empty'), [5000, []]);
  assert.deepEqual(list('p1'), [null, null]);

  db.exec("UPDATE people SET working=1 WHERE id='off'");
  const stored = db.prepare("SELECT asked_people FROM loops WHERE id='asked'").get() as { asked_people: string };
  assert.deepEqual(askedLookers(db, 'p1', 'asked', 5000, stored.asked_people).map((p) => p.id).sort(), ['one', 'two']);
});
