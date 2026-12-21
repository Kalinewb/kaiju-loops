// A caller that is revoked or logged out while a route's JSON body is still arriving gets nothing from that route:
// `jsonObject` asks the guard's re-check once the body is in, so no route has to remember to. Shown for the
// preferences and for a rule; POST /api/tokens and change-password have their own cases in server-token-post-race.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';

type Server = ReturnType<typeof setup>;

const BAD_TOKEN = 'This access token is not valid. It may have been revoked or mistyped. Make a new one in the app.';
const LOG_IN = 'Please log in.';
const settle = () => new Promise((r) => setTimeout(r, 50)); // lets the server reach the point where it waits for the body

/** A request whose body is held back: the server has the headers and waits for the rest. `finish()` sends the body. */
function held(s: Server, method: string, path: string, headers: Record<string, string>, body: unknown) {
  let send!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      send = () => { controller.enqueue(new TextEncoder().encode(JSON.stringify(body))); controller.close(); };
    },
  });
  const answer: Promise<Reply> = Promise.resolve(s.app.request(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http', ...headers },
    body: stream,
    duplex: 'half',
  } as RequestInit)).then(s.read);
  return { finish: async () => { await settle(); send(); return answer; } };
}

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

/** The two routes the test is run against: what each sends, and how to see that it changed nothing. */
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
    const post = held(s, r.method, r.path(), asToken(victim), r.body);
    await settle();
    assert.equal((await s.call('DELETE', `/api/tokens/${id}`)).status, 200);
    const answer = await post.finish();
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
    const post = held(s, r.method, r.path(), { cookie }, r.body);
    await settle();
    assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
    const answer = await post.finish();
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
    const lines = undoLines(s);
    const byToken = await held(s, r.method, r.path(), asToken(full), r.body).finish();
    assert.equal(byToken.status, 200);
    assert.equal(await r.state(s), r.changed);
    assert.equal(undoLines(s), lines + 1);
    const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
    const byLogin = await held(s, r.method, r.path(), { cookie }, { ...r.body, ...(r.name.includes('prefs') ? { mode: 'simple' } : { labelPlain: 'Newer words' }) }).finish();
    assert.equal(byLogin.status, 200);
    assert.notEqual(await r.state(s), r.changed);
    assert.equal(undoLines(s), lines + 2);
  });
}

test('a request with no re-check (a machine joining, the login) still reads its body as before', async (t) => {
  const s = setup(); t.after(s.close);
  const wrong = await held(s, 'POST', '/api/auth/login', {}, { password: 'not it' }).finish();
  assert.equal(wrong.status, 401);
  assert.equal(wrong.json.error, 'Wrong password.');
  const join = await held(s, 'POST', '/api/runner/join', {}, { code: 'no-such-code', name: 'Laptop' }).finish();
  assert.notEqual(join.status, 500);
  assert.notEqual(join.json?.error, LOG_IN);
  assert.notEqual(join.json?.error, BAD_TOKEN);
});
