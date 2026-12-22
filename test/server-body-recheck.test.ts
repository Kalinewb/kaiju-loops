// A caller that is revoked or logged out while a route's JSON body is still arriving gets nothing from that route:
// `jsonObject` asks the guard's re-check once the body is in, so no route has to remember to. Shown for the
// preferences and for a rule; POST /api/tokens and change-password have their own cases in server-token-post-race.test.ts.
// Also shown for a goal, a project, a question's answer, feedback, who does a task, an AI provider's key and a new
// provider's address.
import test from 'node:test';
import assert from 'node:assert/strict';
import { heldBody } from './helpers/held-body.ts';
import { setup } from './helpers/server.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { addTask } from './helpers/engine.ts';
import { providerKey } from '../server/engine/keys.ts';

type Server = ReturnType<typeof setup>;

const BAD_TOKEN = 'This access token is not valid. It may have been revoked or mistyped. Make a new one in the app.';
const LOG_IN = 'Please log in.';

const asToken = (token: string) => ({ authorization: `Bearer ${token}` });
const undoLines = (s: Server) => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
const mode = async (s: Server) => (await s.call('GET', '/api/me')).json.mode;
const ruleLabel = (s: Server) => all<{ label_plain: string }>(s.db, 'SELECT label_plain FROM assign_rules').map((r) => r.label_plain);

/** A project with one person and one rule, for the rules routes. Returns the rule's id. */
function seedRule(s: Server): string {
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('e1','p1','engineer','Engineer 1')").run();
  s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, then_person_id, label_tech, label_plain) VALUES ('r1','p1',1,'{}','e1',NULL,'old tech','old words')").run();
  return 'r1';
}

/** A project with one ready task, for the routes that need no more than that. */
function seedPlain(s: Server): void {
  seedProject(s.db, joinMachine(s.db).machine_id);
}

/** Two tasks on hold, each with one open question whose answer puts it back in the queue. */
function seedQuestions(s: Server): void {
  seedPlain(s);
  addTask(s.db, 'N-2', 2);
  s.db.prepare("UPDATE tasks SET stage='held'").run();
  const ask = s.db.prepare("INSERT INTO questions (id, project_id, task_id, kind, body_code, body_tech, body_plain, choices, created_at) VALUES (?,'p1',?,'limit','limit','3 attempts failed','This was tried three times.',?,1)");
  const choices = JSON.stringify([{ label: 'Try again', action: 'retry' }]);
  ask.run('q1', 'N-1', choices);
  ask.run('q2', 'N-2', choices);
}

/** Two draft projects, and a machine with an AI provider that works, for the start talk. */
function seedDrafts(s: Server): void {
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(machine);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine);
  const draft = s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES (?,?,'New project',0)");
  draft.run('d1', 'D1');
  draft.run('d2', 'D2');
}

/** One text column of every row, oldest first, as one line to compare. */
const texts = (s: Server, sql: string) => all<{ v: string }>(s.db, sql).map((r) => r.v).join(', ');

// An entry with `again` names its own second request for the unrevoked case, and `ok`, the status a change answers with.
/** The two routes the test is run against: what each sends, and how to see that it changed nothing. */
// "The two" are the first two entries. The five after them are the plan, project, question, feedback and assign routes.
const routes = [
  {
    name: 'PATCH /api/me/prefs',
    method: 'PATCH', path: () => '/api/me/prefs', body: { mode: 'advanced' },
    seed: (_s: Server) => {},
    state: (s: Server) => mode(s),
    unchanged: 'simple', changed: 'advanced',
  },
  {
    name: 'PATCH /api/rules/:id',
    method: 'PATCH', path: () => '/api/rules/r1', body: { labelPlain: 'New words' },
    seed: seedRule,
    state: async (s: Server) => ruleLabel(s)[0],
    unchanged: 'old words', changed: 'New words',
  },
  {
    name: 'POST /api/projects/:project/presets',
    method: 'POST', path: () => '/api/projects/p1/presets', body: { name: 'Mine' },
    ok: 201, again: { path: '/api/projects/p1/presets', body: { name: 'Second' }, changed: 'Mine, Second' },
    seed: seedRule, // it adds a working engineer
    state: (s: Server) => texts(s, 'SELECT name AS v FROM presets WHERE builtin=0 ORDER BY rowid'),
    unchanged: '', changed: 'Mine',
  },
  {
    name: 'POST /api/goals',
    method: 'POST', path: () => '/api/goals', body: { title: 'First goal' },
    ok: 201, again: { path: '/api/goals', body: { title: 'Second goal' }, changed: 'First goal, Second goal' },
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT title AS v FROM goals ORDER BY rowid'),
    unchanged: '', changed: 'First goal',
  },
  {
    name: 'PATCH /api/projects/:id',
    method: 'PATCH', path: () => '/api/projects/p1', body: { name: 'Paper' },
    ok: 200, again: { path: '/api/projects/p1', body: { name: 'Pencil' }, changed: 'Pencil' },
    seed: seedPlain,
    state: (s: Server) => texts(s, 'SELECT name AS v FROM projects'),
    unchanged: 'Notch', changed: 'Paper',
  },
  {
    name: 'POST /api/questions/:id/answer',
    method: 'POST', path: () => '/api/questions/q1/answer', body: { choice: 'Try again' },
    ok: 200, again: { path: '/api/questions/q2/answer', body: { choice: 'Try again' }, changed: 'answered ready, answered ready' },
    seed: seedQuestions,
    state: (s: Server) => texts(s, "SELECT q.state || ' ' || t.stage AS v FROM questions q JOIN tasks t ON t.id=q.task_id ORDER BY q.id"),
    unchanged: 'open held, open held', changed: 'answered ready, open held',
  },
  {
    // Good feedback also keeps a lesson, so both tables are read.
    name: 'POST /api/feedback',
    method: 'POST', path: () => '/api/feedback', body: { verdict: 'good', about: { kind: 'screen', name: 'Now' }, note: 'Calm' },
    ok: 201, again: { path: '/api/feedback', body: { verdict: 'bad', about: { kind: 'screen', name: 'Plan' }, note: 'Busy' }, changed: 'good Calm, bad Busy, lesson Calm' },
    seed: seedPlain,
    state: (s: Server) => texts(s, "SELECT v FROM (SELECT 1 AS part, rowid AS n, polarity || ' ' || text AS v FROM feedback UNION ALL SELECT 2, rowid, 'lesson ' || text FROM lessons) ORDER BY part, n"),
    unchanged: '', changed: 'good Calm, lesson Calm',
  },
  {
    name: 'POST /api/tasks/:id/assign',
    method: 'POST', path: () => '/api/tasks/N-1/assign', body: { to: 'e1' },
    ok: 200, again: { path: '/api/tasks/N-1/assign', body: { to: 'owner' }, changed: 'manual e1 1' },
    seed: seedRule, // it adds the person the task is given to
    state: (s: Server) => texts(s, "SELECT assign_mode || ' ' || coalesce(assignee_person_id, 'nobody') || ' ' || assignee_owner AS v FROM tasks"),
    unchanged: 'auto nobody 0', changed: 'manual e1 0',
  },
  {
    name: 'POST /api/tasks/:id/hint',
    method: 'POST', path: () => '/api/tasks/N-1/hint', body: { text: 'x' },
    ok: 200, again: { path: '/api/tasks/N-1/hint', body: { text: 'y' }, changed: 'y' },
    seed: seedPlain,
    state: (s: Server) => texts(s, "SELECT coalesce(hint, 'none') AS v FROM tasks"),
    unchanged: 'none', changed: 'x',
  },
  {
    // The key lives in the secrets file, and saving it writes no undo line: an Undo would have to keep the key.
    name: 'PUT /api/providers/:id/key',
    method: 'PUT', path: () => '/api/providers/api1/key', body: { api_key: 'sk-test-first-not-a-real-key' },
    ok: 200, again: { path: '/api/providers/api1/key', body: { api_key: 'sk-test-second-not-a-real-key' }, changed: 'sk-test-second-not-a-real-key' },
    seed: (s: Server) => { s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('api1','openai-compat','Acme',0)").run(); },
    state: (s: Server) => providerKey(s.dir, 'api1') ?? '',
    unchanged: '', changed: 'sk-test-first-not-a-real-key',
    undoLinesPerChange: 0,
  },
  {
    name: 'POST /api/providers/connect',
    method: 'POST', path: () => '/api/providers/connect', body: { name: 'Acme', base_url: 'https://one.example/v1' },
    ok: 201, again: { path: '/api/providers/connect', body: { name: 'Bolt', base_url: 'https://two.example/v1' }, changed: 'Acme, Bolt' },
    seed: (_s: Server) => {},
    state: (s: Server) => texts(s, 'SELECT name AS v FROM providers ORDER BY rowid'),
    unchanged: '', changed: 'Acme',
  },
  {
    name: 'PUT /api/providers/:id/models',
    method: 'PUT', path: () => '/api/providers/api1/models', body: { models: [{ id: 'one', tier: 'small' }] },
    ok: 200, again: { path: '/api/providers/api1/models', body: { models: [{ id: 'two', tier: 'strong' }] }, changed: '[{"id":"two","tier":"strong","label":"two"}]' },
    seed: (s: Server) => { s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('api1','openai-compat','Acme',0)").run(); },
    state: (s: Server) => texts(s, 'SELECT models AS v FROM providers'),
    unchanged: '[]', changed: '[{"id":"one","tier":"small","label":"one"}]',
  },
  {
    name: 'PATCH /api/providers/:id',
    method: 'PATCH', path: () => '/api/providers/api1', body: { name: 'Bolt' },
    ok: 200, again: { path: '/api/providers/api1', body: { name: 'Core' }, changed: 'Core' },
    seed: (s: Server) => { s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('api1','openai-compat','Acme',0)").run(); },
    state: (s: Server) => texts(s, 'SELECT name AS v FROM providers'),
    unchanged: 'Acme', changed: 'Bolt',
  },
  {
    // A round of the start talk is a queued job and writes no undo line. The second request is for another draft, because
    // one round at a time is asked for each project.
    name: 'POST /api/projects/:id/start-talk',
    method: 'POST', path: () => '/api/projects/d1/start-talk', body: { idea: 'Recipes' },
    ok: 200, again: { path: '/api/projects/d2/start-talk', body: { idea: 'Chores' }, changed: 'Recipes, Chores' },
    seed: seedDrafts,
    state: (s: Server) => texts(s, "SELECT json_extract(payload, '$.talk.idea') AS v FROM jobs ORDER BY rowid"),
    unchanged: '', changed: 'Recipes',
    undoLinesPerChange: 0,
  },
];

for (const r of routes) {
  test(`${r.name}: a full token revoked while its body is held back changes nothing`, async (t) => {
    const s = setup(); t.after(s.close);
    await s.login();
    r.seed(s);
    const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'full' })).json.token as string;
    const id = (await s.call('GET', '/api/tokens')).json.find((x: any) => x.name === 'victim').id as string;
    assert.equal(await r.state(s), r.unchanged);
    const lines = undoLines(s);
    const post = heldBody(s, r.method, r.path(), { 'content-type': 'application/json', ...asToken(victim) });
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
    const post = heldBody(s, r.method, r.path(), { 'content-type': 'application/json', cookie });
    await post.reading;
    assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
    const answer = await post.finish(JSON.stringify(r.body));
    assert.equal(answer.status, 401);
    assert.equal(answer.json.error, LOG_IN);
    await s.login();
    assert.equal(await r.state(s), r.unchanged);
    assert.equal(undoLines(s), lines);
  });

  const { again } = r;
  if (again) {
    test(`${r.name}: a caller that is not revoked while its body is held back still gets its change`, async (t) => {
      const s = setup(); t.after(s.close);
      const full = await s.makeToken('full');
      r.seed(s);
      assert.equal(await r.state(s), r.unchanged);
      const lines = undoLines(s);
      const perChange = ('undoLinesPerChange' in r ? r.undoLinesPerChange : undefined) ?? 1;
      const byToken = await heldBody(s, r.method, r.path(), { 'content-type': 'application/json', ...asToken(full) }).finish(JSON.stringify(r.body));
      assert.equal(byToken.status, r.ok);
      assert.equal(await r.state(s), r.changed);
      assert.equal(undoLines(s), lines + perChange);
      const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
      const byLogin = await heldBody(s, r.method, again.path, { 'content-type': 'application/json', cookie }).finish(JSON.stringify(again.body));
      assert.equal(byLogin.status, r.ok);
      assert.equal(await r.state(s), again.changed);
      assert.equal(undoLines(s), lines + 2 * perChange);
    });
    continue;
  }

  test(`${r.name}: a caller that is not revoked while its body is held back still gets its change`, async (t) => {
    const s = setup(); t.after(s.close);
    const full = await s.makeToken('full');
    r.seed(s);
    const lines = undoLines(s);
    const byToken = await heldBody(s, r.method, r.path(), { 'content-type': 'application/json', ...asToken(full) }).finish(JSON.stringify(r.body));
    assert.equal(byToken.status, 200);
    assert.equal(await r.state(s), r.changed);
    assert.equal(undoLines(s), lines + 1);
    const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
    const byLogin = await heldBody(s, r.method, r.path(), { 'content-type': 'application/json', cookie }).finish(JSON.stringify({ ...r.body, ...(r.name.includes('prefs') ? { mode: 'simple' } : { labelPlain: 'Newer words' }) }));
    assert.equal(byLogin.status, 200);
    assert.notEqual(await r.state(s), r.changed);
    assert.equal(undoLines(s), lines + 2);
  });
}

test('a request with no re-check (a machine joining, the login) still reads its body as before', async (t) => {
  const s = setup(); t.after(s.close);
  const wrong = await heldBody(s, 'POST', '/api/auth/login', { 'content-type': 'application/json' }).finish(JSON.stringify({ password: 'not it' }));
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error, 'Wrong password.');
  const join = await heldBody(s, 'POST', '/api/runner/join', { 'content-type': 'application/json' }).finish(JSON.stringify({ code: 'no-such-code', name: 'Laptop' }));
  assert.notEqual(join.status, 500);
  assert.notEqual(join.json?.error, LOG_IN);
  assert.notEqual(join.json?.error, BAD_TOKEN);
});
