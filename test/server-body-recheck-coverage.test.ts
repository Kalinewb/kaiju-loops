// No route that reads a JSON body may skip the "revoked while sending" check, and a new one cannot skip it unnoticed.
// Part one reads the server's source: every write route (post, patch, put, delete) whose handler calls `jsonObject` or
// `optionalBody` must be proved by a case below, proved by the table in server-body-recheck.test.ts, or be on the EXEMPT
// list with its reason. Part two is the case for each route that is not exempt and not in that table: a request whose
// body is held back, the token revoked (or the login ended), then the body sent: nothing changes and the answer is 401.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { heldBody } from './helpers/held-body.ts';
import { setup } from './helpers/server.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { START_SCHEMA } from '../server/engine/roles/start.ts';

type Server = ReturnType<typeof setup>;

const BAD_TOKEN = 'This access token is not valid. It may have been revoked or mistyped. Make a new one in the app.';
const LOG_IN = 'Please log in.';

/** Routes that read a body and are not shown here, each with why. A route is matched by "METHOD /path". */
const EXEMPT: Record<string, string> = {
  'POST /api/runner/join': 'a machine joining spends a join code; it has no caller to revoke',
  'POST /api/runner/hello': 'checked by the runner token and covered by the runner route tests',
  'POST /api/runner/heartbeat': 'checked by the runner token and covered by the runner route tests',
  'POST /api/runner/claim': 'checked by the runner token and covered by the runner route tests',
  'POST /api/runner/worktrees': 'checked by the runner token and covered by the runner route tests',
  'POST /api/runner/jobs/:id/events': 'checked by the runner token and covered by the runner route tests',
  'POST /api/runner/jobs/:id/finish': 'checked by the runner token and covered by the runner route tests',
};

// ---- Part one: the scanner ----

interface Source { file: string; text: string }
const REGISTRATION = /app\.(post|patch|put|delete)\(\s*'([^']+)'/g;

/** Every "METHOD /path" in the sources whose handler (the text up to the next registration) reads a body. */
function bodyRoutes(sources: Source[]): string[] {
  const found: string[] = [];
  for (const { text } of sources) {
    const any = [...text.matchAll(/app\.(get|post|patch|put|delete)\(\s*'[^']+'/g)];
    for (const m of text.matchAll(REGISTRATION)) {
      const next = any.find((a) => a.index! > m.index!);
      const handler = text.slice(m.index!, next?.index ?? text.length);
      if (/\b(jsonObject|optionalBody)\(/.test(handler)) found.push(`${m[1].toUpperCase()} ${m[2]}`);
    }
  }
  return found;
}

function serverSources(): Source[] {
  const files = [...readdirSync('server/routes').filter((f) => f.endsWith('.ts')).map((f) => `server/routes/${f}`), 'server/app.ts'];
  return files.map((file) => ({ file, text: readFileSync(file, 'utf8') }));
}

/** The routes the first test file proves in its table: read from its `name: 'METHOD /path'` lines. */
const inTable = (): string[] =>
  [...readFileSync('test/server-body-recheck.test.ts', 'utf8').matchAll(/name: '((?:POST|PATCH|PUT|DELETE) [^']+)'/g)].map((m) => m[1]);

/** What is proved, and what is not: the routes found that no case and no exemption names. */
const unproved = (sources: Source[], mine: string[]) => bodyRoutes(sources).filter((r) => !mine.includes(r) && !(r in EXEMPT) && !inTable().includes(r));

// ---- Part two: the cases ----

const asToken = (token: string) => ({ authorization: `Bearer ${token}` });
const undoLines = (s: Server) => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
const texts = (s: Server, sql: string) => all<{ v: string }>(s.db, sql).map((r) => r.v).join(', ');

function seedPlain(s: Server): void { seedProject(s.db, joinMachine(s.db).machine_id); }

/** A project with an engineer e1 and two rules, r1 then r2. */
function seedRules(s: Server): void {
  seedPlain(s);
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('e1','p1','engineer','Engineer 1')").run();
  const rule = s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, then_person_id, label_tech, label_plain) VALUES (?,'p1',?,'{}','e1',NULL,'tech',?)");
  rule.run('r1', 1, 'First rule');
  rule.run('r2', 2, 'Second rule');
}

function seedGoals(s: Server): void {
  seedPlain(s);
  const goal = s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES (?,'p1',?,?,1)");
  goal.run('g1', 1, 'First goal');
  goal.run('g2', 2, 'Second goal');
}

function seedIdea(s: Server): void {
  seedPlain(s);
  s.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Dark mode',1)").run();
}

/** A project with two whole-app promises, x1 then x2. */
function seedItems(s: Server): void {
  seedPlain(s);
  const item = s.db.prepare("INSERT INTO plan_items (id, project_id, kind, text, asked_by, rank, created_at) VALUES (?,'p1','promise',?,'owner',?,1)");
  item.run('x1', 'First promise', 1);
  item.run('x2', 'Second promise', 2);
}
const itemTexts = (s: Server) => texts(s, 'SELECT text AS v FROM plan_items ORDER BY rank');

/** A draft project whose start talk has a summary, and a machine with an AI provider that works. */
function seedSummary(s: Server): void {
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(machine);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('d1','D1','New project',0)").run();
  const summary = { name: 'Recipe box', text: 'Your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
  doneJob(s, 'talk', { role_name: 'start', talk: { idea: 'Recipes', answered: [] }, round: 1, schema: START_SCHEMA }, { questions: [], summary });
}

/** As `seedSummary`, with three example screens drawn from it. */
function seedLooks(s: Server): void {
  seedSummary(s);
  const looks = ['One', 'Two', 'Three'].map((name) => ({ name, line: 'A look.', css: 'body{padding:8px}', html: '<main><h1>Recipes</h1></main>' }));
  doneJob(s, 'drawn', { role_name: 'looks', talk_job: 'talk' }, { looks });
}

/** As `seedLooks`, with the first look chosen and a mock made from it, which added one thing. */
function seedMock(s: Server): void {
  seedLooks(s);
  s.db.prepare("UPDATE jobs SET payload=json_set(payload,'$.chosen',0) WHERE id='drawn'").run();
  const screen = (id: string) => ({ id, title: id, html: `<main id="${id}-part"><h1>Recipes</h1></main>` });
  const mock = { css: 'body{padding:8px}', screens: [screen('list'), screen('add')], added: [{ screen: 'add', part: 'add-part', text: 'A timer.' }] };
  doneJob(s, 'made', { role_name: 'mock', talk_job: 'talk', looks_job: 'drawn', look: 0, kept: [], removed: [], choices: {} }, { mock });
}

/** As `seedMock`, with the added thing kept and a list of promises written from that mock. */
function seedPromises(s: Server): void {
  seedMock(s);
  s.db.prepare(`UPDATE jobs SET payload=json_set(payload,'$.choices.add-part',json('true')) WHERE id='made'`).run();
  const promises = ['You can add a recipe.', 'You can see your recipes.', 'You can remove a recipe.'];
  doneJob(s, 'listed', { role_name: 'promises', mock_job: 'made', choices: { 'add-part': true }, carried: [] }, { promises: { promises, not_included: [] } });
}
/** The owner's sentences in the list; empty while the owner has changed nothing. */
const listTexts = (s: Server) => texts(s, `SELECT json_extract(line.value,'$.text') AS v FROM jobs, json_each(jobs.payload,'$.lines') AS line
  WHERE jobs.id='listed' AND json_extract(line.value,'$.by')='owner' ORDER BY line.key`);

function doneJob(s: Server, id: string, payload: object, answer: object): void {
  s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at, result) VALUES (?,'role','d1',?,'done',1,?)")
    .run(id, JSON.stringify(payload), JSON.stringify({ outcome: 'ok', answer }));
}

const routes = [
  {
    // Asking for example screens queues a job and writes no undo line.
    name: 'POST /api/projects/:id/looks', method: 'POST', path: '/api/projects/d1/looks', body: {}, ok: 200,
    seed: seedSummary,
    state: (s: Server) => texts(s, "SELECT count(*) AS v FROM jobs WHERE json_extract(payload,'$.role_name')='looks'"),
    unchanged: '0', changed: '1',
    undoLinesPerChange: 0,
  },
  {
    name: 'POST /api/projects/:id/looks/choose', method: 'POST', path: '/api/projects/d1/looks/choose', body: { look: 1 }, ok: 200,
    seed: seedLooks,
    state: (s: Server) => texts(s, "SELECT coalesce(json_extract(payload,'$.chosen'), 'none') AS v FROM jobs WHERE id='drawn'"),
    unchanged: 'none', changed: '1',
  },
  {
    // Asking for a mock queues a job and writes no undo line.
    name: 'POST /api/projects/:id/mock', method: 'POST', path: '/api/projects/d1/mock', body: {}, ok: 200,
    seed: (s: Server) => { seedMock(s); s.db.prepare("DELETE FROM jobs WHERE id='made'").run(); },
    state: (s: Server) => texts(s, "SELECT count(*) AS v FROM jobs WHERE json_extract(payload,'$.role_name')='mock'"),
    unchanged: '0', changed: '1',
    undoLinesPerChange: 0,
  },
  {
    name: 'POST /api/projects/:id/mock/parts', method: 'POST', path: '/api/projects/d1/mock/parts', body: { part: 'add-part', kept: false }, ok: 200,
    seed: seedMock,
    state: (s: Server) => texts(s, "SELECT coalesce(json_extract(payload,'$.choices.add-part'), 'none') AS v FROM jobs WHERE id='made'"),
    unchanged: 'none', changed: '0',
  },
  {
    // Asking for the promises queues a job and writes no undo line.
    name: 'POST /api/projects/:id/promises', method: 'POST', path: '/api/projects/d1/promises', body: {}, ok: 200,
    seed: (s: Server) => { seedPromises(s); s.db.prepare("DELETE FROM jobs WHERE id='listed'").run(); },
    state: (s: Server) => texts(s, "SELECT count(*) AS v FROM jobs WHERE json_extract(payload,'$.role_name')='promises'"),
    unchanged: '0', changed: '1',
    undoLinesPerChange: 0,
  },
  {
    name: 'POST /api/projects/:id/promises/lines', method: 'POST', path: '/api/projects/d1/promises/lines',
    body: { kind: 'promise', text: 'You can print a recipe.' }, ok: 200,
    seed: seedPromises, state: listTexts,
    unchanged: '', changed: 'You can print a recipe.',
  },
  {
    // The id of the first line of a list is the first 8 characters of its job's id, then its kind and number.
    name: 'PATCH /api/projects/:id/promises/lines/:line', method: 'PATCH', path: '/api/projects/d1/promises/lines/listed-p1',
    body: { text: 'You can add your own recipe.' }, ok: 200,
    seed: seedPromises, state: listTexts,
    unchanged: '', changed: 'You can add your own recipe.',
  },
  {
    name: 'POST /api/projects/:id/confirm', method: 'POST', path: '/api/projects/d1/confirm', body: {}, ok: 200,
    seed: seedPromises,
    state: (s: Server) => texts(s, 'SELECT count(*) AS v FROM plan_items'),
    unchanged: '0', changed: '6',
  },
  {
    name: 'POST /api/projects/:project/plan-items', method: 'POST', path: '/api/projects/p1/plan-items',
    body: { kind: 'promise', text: 'Third promise' }, ok: 201,
    seed: seedItems, state: itemTexts,
    unchanged: 'First promise, Second promise', changed: 'First promise, Second promise, Third promise',
  },
  {
    name: 'POST /api/projects/:project/loops', method: 'POST', path: '/api/projects/p1/loops',
    body: { name: 'Look after', job: 'maintain' }, ok: 201,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT name AS v FROM loops ORDER BY sort'),
    unchanged: 'Build', changed: 'Build, Look after',
  },
  {
    name: 'PATCH /api/project-loops/:id', method: 'PATCH', path: '/api/project-loops/p1', body: { name: 'Renamed' }, ok: 200,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT name AS v FROM loops'),
    unchanged: 'Build', changed: 'Renamed',
  },
  {
    name: 'PATCH /api/plan-items/:id', method: 'PATCH', path: '/api/plan-items/x1', body: { text: 'Renamed promise' }, ok: 200,
    seed: seedItems, state: itemTexts,
    unchanged: 'First promise, Second promise', changed: 'Renamed promise, Second promise',
  },
  {
    name: 'POST /api/plan-items/:id/move', method: 'POST', path: '/api/plan-items/x2/move', body: { dir: 'up' }, ok: 200,
    seed: seedItems, state: itemTexts,
    unchanged: 'First promise, Second promise', changed: 'Second promise, First promise',
  },
  {
    name: 'POST /api/projects/:project/people', method: 'POST', path: '/api/projects/p1/people',
    body: { name: 'Ada', job_line: 'Builds things', template: 'engineer' }, ok: 201,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT name AS v FROM people ORDER BY rowid'),
    unchanged: '', changed: 'Ada',
  },
  {
    name: 'PATCH /api/people/:id', method: 'PATCH', path: '/api/people/e1', body: { name: 'Renamed' }, ok: 200,
    seed: seedRules,
    state: (s: Server) => texts(s, 'SELECT name AS v FROM people'),
    unchanged: 'Engineer 1', changed: 'Renamed',
  },
  {
    name: 'POST /api/presets/import', method: 'POST', path: '/api/presets/import',
    body: { file: JSON.stringify({ vibmngr_preset: 1, name: 'Mine', line: '', people: [{ template: 'engineer', count: 2 }] }) }, ok: 201,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT name AS v FROM presets WHERE builtin=0 ORDER BY rowid'),
    unchanged: '', changed: 'Mine',
  },
  {
    name: 'PATCH /api/machines/:id', method: 'PATCH', path: '/api/machines/m1', body: { name: 'Renamed' }, ok: 200,
    seed: (s: Server) => { const m = joinMachine(s.db, 'Laptop'); s.db.exec('PRAGMA foreign_keys=OFF'); s.db.prepare('UPDATE machines SET id=? WHERE id=?').run('m1', m.machine_id); s.db.exec('PRAGMA foreign_keys=ON'); },
    state: (s: Server) => texts(s, 'SELECT name AS v FROM machines'),
    unchanged: 'Laptop', changed: 'Renamed',
  },
  {
    name: 'POST /api/projects/:project/rules', method: 'POST', path: '/api/projects/p1/rules',
    body: { personId: 'e1', labelTech: 'tech', labelPlain: 'Third rule' }, ok: 201,
    seed: seedRules,
    state: (s: Server) => texts(s, 'SELECT label_plain AS v FROM assign_rules ORDER BY sort'),
    unchanged: 'First rule, Second rule', changed: 'First rule, Second rule, Third rule',
  },
  {
    name: 'POST /api/projects/:project/areas', method: 'POST', path: '/api/projects/p1/areas',
    body: { name: 'Payments', globs: ['src/pay/**'] }, ok: 201,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT name AS v FROM sensitive_areas ORDER BY sort'),
    unchanged: '', changed: 'Payments',
  },
  {
    name: 'PATCH /api/areas/:id', method: 'PATCH', path: '/api/areas/a1', body: { name: 'Billing' }, ok: 200,
    seed: (s: Server) => {
      seedPlain(s);
      s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES ('a1','p1','Payments','[\"src/pay/**\"]',1)").run();
    },
    state: (s: Server) => texts(s, 'SELECT name AS v FROM sensitive_areas'),
    unchanged: 'Payments', changed: 'Billing',
  },
  {
    name: 'POST /api/projects/:project/lessons', method: 'POST', path: '/api/projects/p1/lessons',
    body: { text: 'Keep it small' }, ok: 201,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT text AS v FROM lessons'),
    unchanged: '', changed: 'Keep it small',
  },
  {
    name: 'PATCH /api/lessons/:id', method: 'PATCH', path: '/api/lessons/l1', body: { text: 'Say why' }, ok: 200,
    seed: (s: Server) => {
      seedPlain(s);
      s.db.prepare("INSERT INTO lessons (id, project_id, text, source) VALUES ('l1','p1','Keep it small','feedback')").run();
    },
    state: (s: Server) => texts(s, 'SELECT text AS v FROM lessons'),
    unchanged: 'Keep it small', changed: 'Say why',
  },
  {
    name: 'PATCH /api/projects/:project/approvals', method: 'PATCH', path: '/api/projects/p1/approvals',
    body: { approvals: [] }, ok: 200,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT approvals AS v FROM projects'),
    unchanged: '["high_risk"]', changed: '[]',
  },
  {
    name: 'PATCH /api/projects/:project/checks', method: 'PATCH', path: '/api/projects/p1/checks',
    body: { full: [{ cmd: 'npm test', expect: 'exit0' }] }, ok: 200,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT check_config AS v FROM projects'),
    unchanged: '{}', changed: '{"full":[{"cmd":"npm test","expect":"exit0"}]}',
  },
  {
    name: 'POST /api/rules/:id/move', method: 'POST', path: '/api/rules/r1/move', body: { to: 2 }, ok: 200,
    seed: seedRules,
    state: (s: Server) => texts(s, 'SELECT id AS v FROM assign_rules ORDER BY sort'),
    unchanged: 'r1, r2', changed: 'r2, r1',
  },
  {
    name: 'PATCH /api/loops/:project/settings', method: 'PATCH', path: '/api/loops/p1/settings', body: { engineers_max: 4 }, ok: 200,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT engineers_max AS v FROM loops'),
    unchanged: '2', changed: '4',
  },
  {
    name: 'PATCH /api/goals/:id', method: 'PATCH', path: '/api/goals/g1', body: { title: 'Renamed goal' }, ok: 200,
    seed: seedGoals,
    state: (s: Server) => texts(s, 'SELECT title AS v FROM goals ORDER BY rank'),
    unchanged: 'First goal, Second goal', changed: 'Renamed goal, Second goal',
  },
  {
    name: 'POST /api/goals/:id/move', method: 'POST', path: '/api/goals/g2/move', body: { dir: 'up' }, ok: 200,
    seed: seedGoals,
    state: (s: Server) => texts(s, 'SELECT id AS v FROM goals ORDER BY rank'),
    unchanged: 'g1, g2', changed: 'g2, g1',
  },
  {
    name: 'POST /api/tasks/:id/top', method: 'POST', path: '/api/tasks/N-1/top', body: {}, ok: 200,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT queue_pin AS v FROM tasks'),
    unchanged: '0', changed: '1',
  },
  {
    name: 'POST /api/ideas/:id/shape', method: 'POST', path: '/api/ideas/i1/shape', body: {}, ok: 200,
    seed: seedIdea,
    state: (s: Server) => texts(s, "SELECT state || ' ' || (SELECT count(*) FROM tasks) AS v FROM ideas"),
    unchanged: 'new 1', changed: 'shaping 2',
  },
  {
    name: 'POST /api/projects', method: 'POST', path: '/api/projects', body: { name: 'Paper' }, ok: 201,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT name AS v FROM projects ORDER BY rowid'),
    unchanged: 'Notch', changed: 'Notch, Paper',
  },
  {
    name: 'POST /api/ideas', method: 'POST', path: '/api/ideas', body: { text: 'Export as CSV' }, ok: 201,
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT text AS v FROM ideas'),
    unchanged: '', changed: 'Export as CSV',
  },
];

test('every route that reads a JSON body is proved here, in the first file, or exempt with a reason', () => {
  const sources = serverSources();
  const found = bodyRoutes(sources);
  assert.ok(found.length >= 20, `the scan found only ${found.length} routes; has the way routes are registered changed?`);
  const missing = unproved(sources, routes.map((r) => r.name));
  assert.deepEqual(missing, [], `these routes read a body and are neither proved nor exempt: ${missing.join('; ')}`);
});

test('every exempt route still exists, and has a reason', () => {
  const found = bodyRoutes(serverSources());
  for (const [route, reason] of Object.entries(EXEMPT)) {
    assert.ok(found.includes(route), `${route} is exempt but no longer reads a body: remove it from EXEMPT`);
    assert.ok(reason.length > 10, `${route} needs a one-line reason`);
  }
  for (const r of routes) assert.ok(found.includes(r.name), `${r.name} has a case here but no longer reads a body`);
});

test('the scan reports a body-reading route nobody proved (a fake source line is added)', () => {
  const fake: Source = { file: 'server/routes/fake.ts', text: "app.post('/api/fake/thing', async (c) => {\n  const body = await jsonObject(c);\n});\napp.get('/api/fake/read', (c) => c.json({}));" };
  const missing = unproved([...serverSources(), fake], routes.map((r) => r.name));
  assert.deepEqual(missing, ['POST /api/fake/thing']);
  const optional: Source = { file: 'server/routes/fake.ts', text: "app.delete('/api/fake/:id', async (c) => { await optionalBody(c); });" };
  assert.deepEqual(unproved([optional], []), ['DELETE /api/fake/:id']);
  // A write route that reads no body is not asked for.
  assert.deepEqual(unproved([{ file: 'x.ts', text: "app.post('/api/fake/none', (c) => c.json({}));" }], []), []);
});

for (const r of routes) {
  test(`${r.name}: a full token revoked while its body is held back changes nothing`, async (t) => {
    const s = setup(); t.after(s.close);
    await s.login();
    r.seed(s);
    const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'full' })).json.token as string;
    const id = (await s.call('GET', '/api/tokens')).json.find((x: any) => x.name === 'victim').id as string;
    assert.equal(await r.state(s), r.unchanged);
    const lines = undoLines(s);
    const post = heldBody(s, r.method, r.path, { 'content-type': 'application/json', ...asToken(victim) });
    await post.reading;
    assert.equal((await s.call('DELETE', `/api/tokens/${id}`)).status, 200);
    const answer = await post.finish(JSON.stringify(r.body));
    assert.equal(answer.status, 401);
    assert.equal(answer.json.error, BAD_TOKEN);
    assert.equal(await r.state(s), r.unchanged);
    assert.equal(undoLines(s), lines);
  });

  test(`${r.name}: a browser login that logs out while its body is held back changes nothing`, async (t) => {
    const s = setup(); t.after(s.close);
    const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
    r.seed(s);
    const lines = undoLines(s);
    const post = heldBody(s, r.method, r.path, { 'content-type': 'application/json', cookie });
    await post.reading;
    assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
    const answer = await post.finish(JSON.stringify(r.body));
    assert.equal(answer.status, 401);
    assert.equal(answer.json.error, LOG_IN);
    await s.login();
    assert.equal(await r.state(s), r.unchanged);
    assert.equal(undoLines(s), lines);
  });

  test(`${r.name}: a caller that is not revoked while its body is held back still gets its change`, async (t) => {
    const s = setup(); t.after(s.close);
    const full = await s.makeToken('full');
    r.seed(s);
    assert.equal(await r.state(s), r.unchanged);
    const lines = undoLines(s);
    const answer = await heldBody(s, r.method, r.path, { 'content-type': 'application/json', ...asToken(full) }).finish(JSON.stringify(r.body));
    assert.equal(answer.status, r.ok, JSON.stringify(answer.json));
    assert.equal(await r.state(s), r.changed);
    assert.equal(undoLines(s), lines + ('undoLinesPerChange' in r ? Number(r.undoLinesPerChange) : 1));
  });
}
