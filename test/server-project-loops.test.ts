// A project's loops over the API: list, add, change, start, stop and remove, each with Undo; what is refused; and that the
// people of one loop stay with it through Undo, a change of preset and a removal.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { PROJECT_LOOP_REFUSAL_CODES, words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

async function server(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const seen: unknown[] = [];
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = ((m: Parameters<typeof publish>[0]) => { seen.push(m); return publish(m); }) as typeof s.hub.publish;
  const machine = joinMachine(s.db);

  const project = async (name = 'Notch', o: { ready?: boolean; machine?: string | null } = {}) => {
    const made = await s.call('POST', '/api/projects', { name, repo_url: 'https://github.com/example/x.git', machine_id: o.machine === undefined ? machine.machine_id : o.machine });
    assert.equal(made.status, 201);
    if (o.ready !== false) assert.equal((await s.call('POST', `/api/projects/${made.json.id}/finish`)).status, 200);
    // These tests add their own "Look after", so the one a new project starts with is taken away first.
    s.db.prepare("DELETE FROM people WHERE loop_id IN (SELECT id FROM loops WHERE project_id=? AND job='maintain')").run(made.json.id);
    s.db.prepare("DELETE FROM loops WHERE project_id=? AND job='maintain'").run(made.json.id);
    return made.json.id as string;
  };
  const add = (p: string, body: Record<string, unknown> = {}) => s.call('POST', `/api/projects/${p}/loops`, { name: 'Look after', job: 'maintain', ...body });
  const made = async (p: string, body: Record<string, unknown> = {}) => {
    const r = await add(p, body);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json as any;
  };
  const list = async (p: string) => (await s.call('GET', `/api/projects/${p}/loops`)).json.loops as any[];
  const patch = (id: string, body: unknown) => s.call('PATCH', `/api/project-loops/${id}`, body);
  const start = (id: string) => s.call('POST', `/api/project-loops/${id}/start`);
  const stop = (id: string) => s.call('POST', `/api/project-loops/${id}/stop`);
  const remove = (id: string) => s.call('DELETE', `/api/project-loops/${id}`);
  const change = (r: Reply) => r.headers.get('x-change-id')!;
  const undo = async (r: Reply) => {
    assert.ok(change(r), `no undo line: ${JSON.stringify(r.json)}`);
    const u = await s.call('POST', `/api/undo/${change(r)}`);
    assert.equal(u.status, 200, JSON.stringify(u.json));
    return u;
  };

  const rows = (sql: string) => all<Record<string, unknown>>(s.db, sql).map((r) => ({ ...r }));
  /** Everything these routes may write, to show that a refusal wrote nothing. */
  const stored = () => ({ loops: rows('SELECT * FROM loops ORDER BY id'), people: rows('SELECT * FROM people ORDER BY id'), lines: rows('SELECT id FROM changes ORDER BY id') });
  const people = (loop: string) => rows(`SELECT * FROM people WHERE loop_id='${loop}' ORDER BY sort, rowid`);
  const person = (id: string) => rows(`SELECT * FROM people WHERE id='${id}'`)[0];
  const loopRow = (id: string) => rows(`SELECT * FROM loops WHERE id='${id}'`)[0];
  const task = (p: string, id: string, loop: string, stage = 'building') => {
    s.db.prepare(`INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES (?,?,(SELECT coalesce(max(seq),0)+1 FROM tasks),'T',?,1,'["x"]',1,1)`).run(id, p, stage);
    s.db.prepare('INSERT INTO attempts (id, task_id, n, loop_id, started_at) VALUES (?,?,1,?,1)').run(`a-${id}`, id, loop);
  };
  /** A refusal of these routes: its status, its code and both wordings, and nothing written. */
  const refused = async (send: () => Promise<Reply>, status: number, code: string) => {
    const before = stored();
    seen.length = 0;
    const r = await send();
    assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, code);
    assert.ok(r.json.tech && r.json.error && r.json.tech !== r.json.error, code);
    if ((PROJECT_LOOP_REFUSAL_CODES as readonly string[]).includes(code)) assert.deepEqual([r.json.tech, r.json.error], [words(code).tech, words(code).plain]);
    assert.equal(r.headers.get('x-change-id'), null);
    assert.deepEqual(stored(), before, `${code} wrote something`);
    assert.deepEqual(seen, []);
  };
  return { ...s, seen, machine, project, add, made, list, patch, start, stop, remove, change, undo, rows, stored, people, person, loopRow, task, refused };
}

const TEAM = [{ template: 'engineer', count: 2 }, { template: 'reviewer', count: 1 }];

test('the list has the Build loop first, with job, wake rule, limits, people and the reason in both wordings', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p, { people: TEAM, engineers_max: 3 });
  const check = await s.made(p, { name: 'Weekly check', job: 'check', wakes: 'every_n_merges', wakes_arg: 7 });
  s.db.prepare('UPDATE loops SET sort=-1 WHERE id=?').run(check.id);
  const r = await s.call('GET', `/api/projects/${p}/loops`);
  assert.equal(r.status, 200);
  // The team's own checking loops stand between: they were made with the team, before 'Look after'.
  assert.deepEqual(r.json.loops.map((l: any) => l.name), ['Build', 'Weekly check', 'Checks every 5 merges', 'Checks when ideas run low', 'Look after']);
  const [build, second, , , third] = r.json.loops;
  assert.deepEqual([build.id, second.id, third.id], [p, check.id, care.id]);
  assert.deepEqual([build.name, build.job, build.wakes, build.wakes_arg, build.state], ['Build', 'build', 'always', null, 'setting_up']);
  assert.equal(build.reason.code, 'loop_stopped_ready');
  assert.ok(build.people.some((x: any) => x.name === 'Lead' && x.template === 'lead' && x.working));
  assert.ok(!build.people.some((x: any) => care.people.some((y: any) => y.id === x.id)), 'another loop’s people are not Build’s');
  assert.deepEqual([second.job, second.wakes, second.wakes_arg, second.people], ['check', 'every_n_merges', 7, []]);
  assert.deepEqual(third.people.map((x: any) => [x.name, x.count, x.working]), [['Engineer', 2, true], ['Reviewer', 1, true]]);
  assert.deepEqual(third.limits, { goal: 'steady', week_share: 50, engineers_max: 3, reserve_pct: 20 });
  for (const l of r.json.loops) assert.ok(l.reason.code && l.reason.tech && l.reason.plain);
  const key = one<{ key: string }>(s.db, 'SELECT key FROM projects WHERE id=?', p).key;
  assert.deepEqual((await s.call('GET', `/api/projects/${key}/loops`)).json, r.json);
  assert.equal((await s.call('GET', '/api/projects/nope/loops')).status, 404);
});

test('a running loop says what reasonOf says, and that its computer is away', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p, { engineers_max: 2 });
  const started = await s.start(care.id);
  assert.deepEqual([started.json.state, started.json.reason.code], ['running', 'loop_running']);
  s.db.prepare("UPDATE machines SET state='asleep'").run();
  assert.equal((await s.list(p)).find((l) => l.id === care.id).reason.code, 'loop_machine_away');
});

test('the old loops addresses still show and move only the Build loop', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p);
  await s.start(care.id);
  const [entry, ...more] = (await s.call('GET', '/api/loops')).json.loops;
  assert.deepEqual([more.length, entry.project_id, entry.state], [0, p, 'setting_up']);
  assert.equal((await s.call('POST', `/api/loops/${p}/start`)).json.state, 'running');
  assert.equal((await s.call('POST', `/api/loops/${p}/stop`)).json.state, 'stopped');
  assert.equal(s.loopRow(care.id).state, 'running');
});

test('an added loop is stopped, keeps its people, and Undo takes it away and brings it back with the same ids', async (t) => {
  const s = await server(t);
  const p = await s.project();
  s.seen.length = 0;
  const r = await s.add(p, { people: TEAM });
  assert.equal(r.status, 201);
  assert.deepEqual(s.seen, [{ topic: 'loops' }]);
  assert.equal(s.stored().lines.filter((l) => l.id === s.change(r)).length, 1);
  const id = r.json.id as string;
  const row = s.loopRow(id);
  assert.deepEqual([row.state, row.sort, row.reserve_pct, row.engineers_max, row.goal, row.week_share], ['stopped', 3, 20, 2, 'steady', 50]);
  assert.ok(row.state_reason_code && row.state_reason_tech && row.state_reason_plain);
  const members = s.people(id);
  assert.deepEqual(members.map((m) => [m.template, m.count]), [['engineer', 2], ['reviewer', 1]]);

  const undone = await s.undo(r);
  assert.equal(s.loopRow(id), undefined);
  for (const m of members) assert.equal(s.person(m.id as string), undefined);
  const redone = await s.undo(undone);
  assert.deepEqual(s.loopRow(id), row);
  assert.deepEqual(s.people(id), members);
  await s.undo(redone);
  assert.equal(s.loopRow(id), undefined);
});

test('Undo of adding a loop is refused once the loop or its team was changed, and changes nothing', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const first = await s.add(p);
  assert.equal((await s.patch(first.json.id, { people: [{ template: 'lead', count: 1 }] })).status, 200);
  const before = s.stored();
  const no = await s.call('POST', `/api/undo/${s.change(first)}`);
  assert.deepEqual([no.status, no.json.code], [409, 'undo_changed_since']);
  assert.deepEqual(s.stored(), before);
});

test('an added loop needs a name, a job that is not build, and a wake rule that fits the job', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const cases: [Record<string, unknown>, string][] = [
    [{ job: 'build' }, 'loop_second_build'],
    [{ job: 'deploy' }, 'loop_bad_job'],
    [{ job: undefined }, 'loop_bad_job'],
    [{ name: undefined }, 'loop_no_name'],
    [{ name: '   ' }, 'loop_no_name'],
    [{ name: 7 }, 'loop_no_name'],
    [{ name: 'n'.repeat(61) }, 'loop_name_long'],
    [{ wakes: 'daily' }, 'loop_only_always'],
    [{ wakes: 'sometimes' }, 'loop_bad_wakes'],
    [{ job: 'check' }, 'loop_check_needs_moment'],
    [{ job: 'check', wakes: 'always' }, 'loop_check_needs_moment'],
    [{ job: 'check', wakes: 'every_minutes', wakes_arg: 0 }, 'loop_bad_wakes_arg'],
    [{ job: 'check', wakes: 'every_minutes', wakes_arg: 10001 }, 'loop_bad_wakes_arg'],
    [{ job: 'check', wakes: 'every_minutes', wakes_arg: null }, 'loop_bad_wakes_arg'],
    [{ job: 'check', wakes: 'daily', wakes_arg: 3 }, 'loop_wakes_arg_unused'],
    [{ reserve_pct: 51 }, 'loop_bad_reserve'],
    [{ reserve_pct: -1 }, 'loop_bad_reserve'],
    [{ reserve_pct: 1.5 }, 'loop_bad_reserve'],
    [{ goal: 'fast', week_share: 25 }, 'loop_share_hidden'],
    [{ preset_id: 'product-team' }, 'loop_unknown_field'],
    [{ finish_by: 1 }, 'loop_unknown_field'],
    [{ state: 'running' }, 'loop_unknown_field'],
    // The limits and the team are judged by the schema, in its own words.
    [{ engineers_max: 21 }, 'setup_too_large'],
    [{ engineers_max: -1 }, 'setup_too_small'],
    [{ engineers_max: '2' }, 'setup_not_whole'],
    [{ goal: 'whenever' }, 'setup_not_an_option'],
    [{ week_share: 30 }, 'setup_not_an_option'],
    [{ people: 'everyone' }, 'setup_wrong_type'],
    [{ people: [{ template: 'custom', count: 1 }] }, 'setup_bad_team'],
    [{ people: [{ template: 'engineer', count: 21 }] }, 'setup_bad_team'],
    [{ people: [{ template: 'engineer', count: 1 }, { template: 'engineer', count: 1 }] }, 'setup_bad_team'],
  ];
  for (const [body, code] of cases) await s.refused(() => s.add(p, body), 400, code);
  await s.refused(() => s.add('nope'), 404, 'refusal_project_gone');
});

test('the wake number of a check loop starts at its usual value, and goes when the rule takes none', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const l = await s.made(p, { job: 'check', wakes: 'every_minutes' });
  assert.equal(l.wakes_arg, 10);
  assert.equal((await s.patch(l.id, { wakes: 'every_n_merges' })).json.wakes_arg, 5);
  assert.equal((await s.patch(l.id, { wakes_arg: 8 })).json.wakes_arg, 8);
  assert.equal((await s.patch(l.id, { wakes: 'daily' })).json.wakes_arg, null);
  const toCare = await s.patch(l.id, { job: 'maintain' });
  assert.deepEqual([toCare.json.job, toCare.json.wakes], ['maintain', 'always']);
  await s.refused(() => s.patch(l.id, { job: 'check' }), 400, 'loop_check_needs_moment');
});

test('a change stores every value, writes one line, and Undo and undoing the Undo work', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const made = await s.made(p, { job: 'check', wakes: 'daily' });
  const before = s.loopRow(made.id);
  s.seen.length = 0;
  const r = await s.patch(made.id, { name: 'Audit', wakes: 'every_minutes', wakes_arg: 30, goal: 'steady', week_share: 25, engineers_max: 5, reserve_pct: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(s.seen, [{ topic: 'loops' }]);
  assert.deepEqual([r.json.name, r.json.wakes, r.json.wakes_arg], ['Audit', 'every_minutes', 30]);
  assert.deepEqual(r.json.limits, { goal: 'steady', week_share: 25, engineers_max: 5, reserve_pct: 0 });
  const after = s.loopRow(made.id);
  const undone = await s.undo(r);
  assert.deepEqual(s.loopRow(made.id), before);
  await s.undo(undone);
  assert.deepEqual(s.loopRow(made.id), after);

  const lines = s.stored().lines.length;
  s.seen.length = 0;
  const same = await s.patch(made.id, { name: 'Audit', week_share: 25 });
  assert.deepEqual([same.status, s.change(same), s.stored().lines.length, s.seen.length], [200, null, lines, 0]);
});

test('the listed team replaces the working one without deleting anybody, and Undo puts the people back', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const made = await s.made(p, { people: TEAM });
  const [engineer, reviewer] = s.people(made.id);
  const before = s.people(made.id);
  const r = await s.patch(made.id, { people: [{ template: 'engineer', count: 4 }, { template: 'lead', count: 1 }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const after = s.people(made.id);
  assert.deepEqual(after.map((m) => [m.template, m.count, m.working]), [['engineer', 4, 1], ['reviewer', 1, 0], ['lead', 1, 1]]);
  assert.deepEqual([after[0].id, after[1].id], [engineer.id, reviewer.id]);
  const undone = await s.undo(r);
  assert.deepEqual(s.people(made.id), before);
  await s.undo(undone);
  assert.deepEqual(s.people(made.id), after);
  // The same list again changes nothing.
  assert.equal(s.change(await s.patch(made.id, { people: [{ template: 'engineer', count: 4 }, { template: 'lead', count: 1 }] })), null);
  await s.patch(made.id, { people: [] });
  assert.ok(s.people(made.id).every((m) => m.working === 0));
});

test('the Build loop can be changed, but not its job or a share kept for it', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const r = await s.patch(p, { name: 'Building', engineers_max: 4, job: 'build', reserve_pct: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.name, r.json.limits.engineers_max, r.json.job], ['Building', 4, 'build']);
  await s.undo(r);
  assert.equal(s.loopRow(p).name, 'Build');
  await s.refused(() => s.patch(p, { job: 'maintain' }), 400, 'loop_build_job_fixed');
  await s.refused(() => s.patch(p, { reserve_pct: 10 }), 400, 'loop_build_reserve');
  await s.refused(() => s.patch(p, { wakes: 'daily' }), 400, 'loop_only_always');
});

test('a change is refused for a second Build loop, a running loop’s job and a loop that is not there', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const l = await s.made(p);
  await s.refused(() => s.patch(l.id, { job: 'build' }), 400, 'loop_second_build');
  await s.start(l.id);
  await s.refused(() => s.patch(l.id, { job: 'check', wakes: 'daily' }), 409, 'loop_job_running');
  assert.equal((await s.patch(l.id, { name: 'Care' })).status, 200, 'other values change while it runs');
  await s.refused(() => s.patch('nope', { name: 'X' }), 404, 'loop_gone');
  await s.refused(() => s.start('nope'), 404, 'loop_gone');
  await s.refused(() => s.stop('nope'), 404, 'loop_gone');
  await s.refused(() => s.remove('nope'), 404, 'loop_gone');
});

test('Undo of a change of job is refused while the loop runs', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const l = await s.made(p);
  const r = await s.patch(l.id, { job: 'check', wakes: 'daily' });
  await s.start(l.id);
  const before = s.stored();
  const no = await s.call('POST', `/api/undo/${s.change(r)}`);
  assert.deepEqual([no.status, no.json.code], [409, 'loop_job_running']);
  assert.deepEqual(s.stored(), before);
});

test('a damaged or oversized body changes nothing', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const l = await s.made(p);
  const big = { name: 'Big', job: 'maintain', people: Array.from({ length: 2000 }, () => ({ template: 'engineer', count: 1 })) };
  await s.refused(() => s.call('POST', `/api/projects/${p}/loops`, big), 413, 'loop_body_too_big');
  await s.refused(() => s.patch(l.id, { name: 'x'.repeat(20_000) }), 413, 'loop_body_too_big');
  for (const body of [[], 'text', 5, null]) {
    await s.refused(() => s.call('POST', `/api/projects/${p}/loops`, body), 400, 'json_not_object');
    await s.refused(() => s.patch(l.id, body), 400, 'json_not_object');
  }
  await s.refused(() => s.patch(l.id, { name: 'Fine', engineers_max: 99 }), 400, 'setup_too_large');
});

test('start and stop follow the rules of the loops routes, for the loop’s own project', async (t) => {
  const s = await server(t);
  const draft = await s.project('Draft', { ready: false });
  const d = await s.made(draft);
  assert.equal(d.reason.code, 'loop_setting_up', 'not ready to start before the setup is finished');
  await s.refused(() => s.start(d.id), 400, 'loops_not_set_up');
  const bare = await s.project('Bare', { ready: false, machine: null });
  s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(bare);
  const b = await s.made(bare);
  await s.refused(() => s.start(b.id), 400, 'loops_no_machine');
  // Stopping a stopped loop changes nothing.
  const lines = s.stored().lines.length;
  const idle = await s.stop(b.id);
  assert.deepEqual([idle.status, s.change(idle), s.stored().lines.length], [200, null, lines]);
});

test('a stop waits for the loop’s own tasks only, and each move can be undone and redone', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p);
  s.seen.length = 0;
  const started = await s.start(care.id);
  assert.deepEqual([started.status, started.json.state, s.seen], [200, 'running', [{ topic: 'loops' }]]);
  assert.ok(s.loopRow(care.id).started_at);
  assert.equal(s.change(await s.start(care.id)), null);

  s.task(p, 'N-1', p); // the Build loop's own work does not hold another loop
  const quick = await s.stop(care.id);
  assert.equal(quick.json.state, 'stopped');
  await s.undo(quick);
  assert.equal(s.loopRow(care.id).state, 'running');

  s.task(p, 'N-2', care.id);
  const stopping = await s.stop(care.id);
  assert.deepEqual([stopping.json.state, stopping.json.reason.code], ['stopping', 'loop_stopping']);
  await s.refused(() => s.remove(care.id), 409, 'loop_remove_running');
  const undone = await s.undo(stopping);
  assert.equal(s.loopRow(care.id).state, 'running');
  await s.undo(undone);
  assert.equal(s.loopRow(care.id).state, 'stopping');
  assert.equal((await s.stop(care.id)).json.state, 'stopped', 'a second stop ends it at once');

  const again = await s.start(care.id);
  const back = await s.undo(again);
  assert.equal(s.loopRow(care.id).state, 'stopped');
  await s.undo(back);
  assert.equal(s.loopRow(care.id).state, 'running');
});

test('the Build loop and a running loop are not removed', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p);
  await s.refused(() => s.remove(p), 409, 'loop_remove_build');
  await s.start(care.id);
  await s.refused(() => s.remove(care.id), 409, 'loop_remove_running');
});

test('removing a loop takes its people and keeps tasks and attempts; Undo brings all back with the same ids', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p, { people: TEAM });
  s.task(p, 'N-1', care.id, 'merged');
  const row = s.loopRow(care.id);
  const members = s.people(care.id);
  const attempt = () => s.rows("SELECT loop_id FROM attempts WHERE id='a-N-1'")[0].loop_id;
  s.seen.length = 0;
  const r = await s.remove(care.id);
  assert.equal(r.status, 200);
  assert.deepEqual(s.seen, [{ topic: 'loops' }]);
  assert.equal(s.loopRow(care.id), undefined);
  for (const m of members) assert.equal(s.person(m.id as string), undefined);
  assert.equal(s.rows('SELECT id FROM tasks').length, 1);
  assert.equal(attempt(), null);

  const undone = await s.undo(r);
  assert.deepEqual(s.loopRow(care.id), row);
  assert.deepEqual(s.people(care.id), members);
  assert.equal(attempt(), care.id);
  const redone = await s.undo(undone);
  assert.equal(s.loopRow(care.id), undefined);
  assert.deepEqual(s.people(care.id), []);
  await s.undo(redone);
  assert.deepEqual(s.people(care.id), members);
  assert.equal(attempt(), care.id);
});

test('a person a task, a rule or past work names moves to the Build loop and rests; Undo moves them back', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p, { people: [...TEAM, { template: 'lead', count: 1 }, { template: 'translator', count: 1 }] });
  const [engineer, reviewer, lead, translator] = s.people(care.id);
  s.db.prepare("INSERT INTO model_runs (id, project_id, person_id, role, started_at) VALUES ('m1',?,?,'build',1)").run(p, engineer.id as string);
  s.db.prepare("INSERT INTO assign_rules (id, project_id, person_id, match) VALUES ('r1',?,?,'{}')").run(p, reviewer.id as string);
  s.db.prepare('UPDATE people SET working=0 WHERE id=?').run(reviewer.id as string);
  s.task(p, 'N-1', care.id, 'merged');
  s.db.prepare('UPDATE tasks SET assignee_person_id=? WHERE id=?').run(lead.id as string, 'N-1');
  const before = s.people(care.id);

  const r = await s.remove(care.id);
  assert.equal(r.status, 200);
  for (const m of [engineer, reviewer, lead]) assert.deepEqual([s.person(m.id as string).loop_id, s.person(m.id as string).working], [p, 0]);
  assert.equal(s.person(translator.id as string), undefined);
  assert.equal(s.rows("SELECT person_id FROM model_runs WHERE id='m1'")[0].person_id, engineer.id);
  assert.equal(s.rows("SELECT person_id FROM assign_rules WHERE id='r1'")[0].person_id, reviewer.id);
  assert.equal(s.rows("SELECT assignee_person_id FROM tasks WHERE id='N-1'")[0].assignee_person_id, lead.id);

  const undone = await s.undo(r);
  assert.deepEqual(s.people(care.id), before);
  await s.undo(undone);
  assert.deepEqual([s.person(engineer.id as string).loop_id, s.person(engineer.id as string).working], [p, 0]);
});

test('Undo of a removal is refused when a moved person was changed since', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p, { people: [{ template: 'engineer', count: 1 }] });
  const [engineer] = s.people(care.id);
  s.db.prepare("INSERT INTO model_runs (id, project_id, person_id, role, started_at) VALUES ('m1',?,?,'build',1)").run(p, engineer.id as string);
  const r = await s.remove(care.id);
  assert.equal((await s.call('PATCH', `/api/people/${engineer.id}`, { working: true })).status, 200);
  const before = s.stored();
  const no = await s.call('POST', `/api/undo/${s.change(r)}`);
  assert.deepEqual([no.status, no.json.code], [409, 'undo_changed_since']);
  assert.deepEqual(s.stored(), before);
});

test('Undo of removing a person brings them back in their loop, and is refused when the loop is gone', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p);
  const added = await s.call('POST', `/api/projects/${p}/people`, { name: 'Ada', job_line: 'Builds', template: 'engineer' });
  const id = added.json.id as string;
  s.db.prepare('UPDATE people SET loop_id=? WHERE id=?').run(care.id, id);
  // The add's line was written before the move, so write the person's loop into it as a later add would.
  s.db.prepare("UPDATE changes SET after=json_set(after, '$.loop_id', ?) WHERE id=?").run(care.id, s.change(added));
  const removed = await s.undo(added);
  assert.equal(s.person(id), undefined);
  const back = await s.undo(removed);
  assert.equal(s.person(id).loop_id, care.id);

  const gone = await s.undo(back);
  assert.equal((await s.remove(care.id)).status, 200);
  const before = s.stored();
  const no = await s.call('POST', `/api/undo/${s.change(gone)}`);
  assert.deepEqual([no.status, no.json.code], [409, 'restore_need_gone']);
  assert.deepEqual(s.stored(), before);
});

test('Undo of changing a person keeps them in their loop, and an older line without a loop still undoes', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p, { people: [{ template: 'engineer', count: 1 }] });
  const [engineer] = s.people(care.id);
  const renamed = await s.call('PATCH', `/api/people/${engineer.id}`, { name: 'Ada' });
  await s.undo(renamed);
  assert.deepEqual(s.person(engineer.id as string), engineer);

  const again = await s.call('PATCH', `/api/people/${engineer.id}`, { name: 'Bo' });
  s.db.prepare("UPDATE changes SET before=json_remove(before, '$.loop_id'), after=json_remove(after, '$.loop_id') WHERE id=?").run(s.change(again));
  await s.undo(again);
  assert.deepEqual(s.person(engineer.id as string), engineer);
});

test('Undo of changing a person is refused when the loop they were in is gone', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p, { people: [{ template: 'engineer', count: 1 }] });
  const [engineer] = s.people(care.id);
  s.db.prepare("INSERT INTO model_runs (id, project_id, person_id, role, started_at) VALUES ('m1',?,?,'build',1)").run(p, engineer.id as string);
  s.db.prepare('UPDATE people SET working=0 WHERE id=?').run(engineer.id as string);
  const renamed = await s.call('PATCH', `/api/people/${engineer.id}`, { name: 'Ada' });
  assert.equal((await s.remove(care.id)).status, 200); // moves them to the Build loop, still resting
  const before = s.stored();
  const no = await s.call('POST', `/api/undo/${s.change(renamed)}`);
  assert.deepEqual([no.status, no.json.code], [409, 'restore_need_gone']);
  assert.deepEqual(s.stored(), before);
});

test('choosing another preset reads and changes only the Build loop’s people', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const care = await s.made(p, { people: [{ template: 'engineer', count: 9 }, { template: 'translator', count: 1 }] });
  s.db.prepare("UPDATE people SET working=0 WHERE loop_id=? AND template='translator'").run(care.id);
  const others = s.people(care.id);
  const settings = () => s.call('GET', `/api/loops/${p}/settings`).then((r) => r.json.values);
  assert.equal((await settings()).engineers_max, 3);
  const r = await s.call('PATCH', `/api/loops/${p}/settings`, { preset_id: 'maintenance-team' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // Two engineers work in the Build loop now; the nine of the other loop are neither counted, rested nor woken.
  assert.equal((await settings()).engineers_max, 2);
  assert.deepEqual(s.people(care.id), others);
  const undone = await s.undo(r);
  assert.equal((await settings()).engineers_max, 3);
  assert.deepEqual(s.people(care.id), others);
  await s.undo(undone);
  assert.deepEqual(s.people(care.id), others);
});

test('finishing a setup still gives the Build loop its team when another loop already has people', async (t) => {
  const s = await server(t);
  const p = await s.project('Later', { ready: false });
  await s.made(p, { people: [{ template: 'engineer', count: 1 }] });
  assert.equal((await s.call('POST', `/api/projects/${p}/finish`)).status, 200);
  const loops = await s.list(p);
  const [build, care] = ['build', 'maintain'].map((job) => loops.find((l) => l.job === job));
  assert.ok(build.people.some((x: any) => x.template === 'lead'));
  assert.equal(care.people.length, 1);
});

test('a loop of another project is not reached through the wrong project’s address', async (t) => {
  const s = await server(t);
  const a = await s.project('Alpha');
  const b = await s.project('Beta', { machine: null, ready: false });
  s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(b);
  const theirs = await s.made(b);
  // Alpha's list holds its own loops only: Build, and the checking loops its team came with.
  const listed = await s.list(a);
  assert.deepEqual(listed.filter((l) => l.project_id !== a), []);
  assert.deepEqual(listed.filter((l) => l.job !== 'check').map((l) => l.id), [a]);
  // The project is the stored row's: Alpha's computer does not let Beta's loop start, and nothing in a request names one.
  await s.refused(() => s.start(theirs.id), 400, 'loops_no_machine');
  await s.refused(() => s.patch(theirs.id, { project_id: a }), 400, 'loop_unknown_field');
  await s.refused(() => s.add(a, { project_id: b }), 400, 'loop_unknown_field');
  // A loop's id is not a project's: the addresses that take a project refuse it.
  const own = await s.made(a);
  for (const id of [theirs.id, own.id]) {
    const before = s.stored();
    for (const [method, path, body] of [['GET', `/api/projects/${id}/loops`], ['POST', `/api/loops/${id}/start`], ['POST', `/api/loops/${id}/stop`],
      ['GET', `/api/loops/${id}/settings`], ['PATCH', `/api/loops/${id}/settings`, { engineers_max: 9 }]] as [string, string, unknown?][]) {
      assert.equal((await s.call(method, path, body)).status, 404, `${method} ${path}`);
    }
    assert.deepEqual(s.stored(), before);
  }
});

test('a machine’s token gets no access, and a request without a login gets none', async (t) => {
  const s = await server(t);
  const p = await s.project();
  const l = await s.made(p);
  const before = s.stored();
  const calls: [string, string, unknown?][] = [['GET', `/api/projects/${p}/loops`], ['POST', `/api/projects/${p}/loops`, { name: 'X', job: 'maintain' }],
    ['PATCH', `/api/project-loops/${l.id}`, { name: 'X' }], ['POST', `/api/project-loops/${l.id}/start`], ['POST', `/api/project-loops/${l.id}/stop`],
    ['DELETE', `/api/project-loops/${l.id}`]];
  for (const [method, path, body] of calls) {
    assert.equal((await s.withToken(s.machine.token, method, path, body)).status, 403, `${method} ${path}`);
    assert.equal((await s.raw(path, { method, body })).status, 401, `${method} ${path}`);
  }
  const read = await s.makeToken('read');
  for (const [method, path, body] of calls.slice(1)) assert.equal((await s.withToken(read, method, path, body)).status, 403, `${method} ${path}`);
  assert.deepEqual({ ...s.stored(), lines: [] }, { ...before, lines: [] });
});

test('every refusal of these routes has a plain wording with no code in it', () => {
  for (const code of PROJECT_LOOP_REFUSAL_CODES) {
    const w = words(code);
    assert.ok(w.tech && w.plain && w.tech !== w.plain, code);
    assert.ok(!w.plain.includes('_'), code);
  }
});
