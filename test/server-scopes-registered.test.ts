// Every route the server registers has a stated power level, and a new route cannot become callable by a weaker token unnoticed.
// The registrations are read from the sources (as server-body-recheck-coverage.test.ts does). One table gives each
// "METHOD /path" the weakest token level that may call it; a second lists the routes that need no token, with why.
// The table records what the code does today (server/auth.ts: tokenMay); changing a level there makes a line here fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { TOKEN_SCOPES, scopeNeeded, tokenMay } from '../server/auth.ts';
import type { TokenScope } from '../server/auth.ts';

/** The weakest level that may call each registered route that needs a token. */
const LEVELS: Record<string, TokenScope> = {
  // looking
  'GET /api/ask': 'read',
  'GET /api/feedback/choices': 'read',
  'GET /api/insights': 'read',
  'GET /api/meters': 'read',
  'GET /api/providers': 'read',
  'GET /api/providers/:id/models': 'read',
  'GET /api/sample': 'read',
  'GET /api/jobs/:id/log': 'read',
  'GET /api/loops/:project/settings': 'read',
  'GET /api/loops': 'read',
  'GET /api/projects/:project/loops': 'read',
  'GET /api/machines': 'read',
  'GET /api/now': 'read',
  'GET /api/projects/:project/people': 'read',
  'GET /api/project-loops/:id/people': 'read',
  'GET /api/plan': 'read',
  'GET /api/queue': 'read',
  'GET /api/projects/:project/plan-items': 'read',
  'GET /api/projects': 'read',
  'GET /api/projects/:id/looks': 'read',
  'GET /api/projects/:id/mock': 'read',
  'GET /api/projects/:id/promises': 'read',
  'GET /api/projects/:id/confirm': 'read',
  'GET /api/projects/:id/read': 'read',
  'GET /api/projects/:id/start-talk': 'read',
  'GET /api/questions': 'read',
  'GET /api/projects/:project/rules': 'read',
  'GET /api/projects/:project/areas': 'read',
  'GET /api/projects/:project/lessons': 'read',
  'GET /api/projects/:project/approvals': 'read',
  'GET /api/projects/:project/checks': 'read',
  'GET /api/presets': 'read',
  'GET /api/presets/:id/file': 'read',
  'GET /api/tasks/:id': 'read',
  'GET /api/me': 'read',
  'GET /api/stream': 'read',
  'GET /api/whoami': 'read',
  // doing (operate)
  'POST /api/ideas': 'operate',
  'POST /api/feedback': 'operate',
  'PATCH /api/loops/:project/settings': 'operate',
  'POST /api/projects/:project/presets': 'operate',
  'DELETE /api/presets/:id': 'operate',
  'POST /api/presets/import': 'operate',
  'POST /api/loops/:project/start': 'operate',
  'POST /api/loops/:project/stop': 'operate',
  'POST /api/projects/:project/loops': 'operate',
  'PATCH /api/project-loops/:id': 'operate',
  'POST /api/project-loops/:id/start': 'operate',
  'POST /api/project-loops/:id/stop': 'operate',
  'POST /api/project-loops/:id/ask': 'operate',
  'DELETE /api/project-loops/:id': 'operate',
  'POST /api/projects/:project/people': 'operate',
  'PATCH /api/people/:id': 'operate',
  'PATCH /api/machines/:id': 'operate',
  'POST /api/goals': 'operate',
  'PATCH /api/goals/:id': 'operate',
  'POST /api/goals/:id/move': 'operate',
  'POST /api/tasks/:id/top': 'operate',
  'POST /api/ideas/:id/shape': 'operate',
  'POST /api/ideas/:id/drop': 'operate',
  'POST /api/projects/:project/plan-items': 'operate',
  'PATCH /api/plan-items/:id': 'operate',
  'POST /api/plan-items/:id/move': 'operate',
  'POST /api/plan-items/:id/open': 'operate',
  // by the token rule; the route itself also refuses an operate token (server/routes/plan-items.ts)
  'POST /api/plan-items/:id/drop': 'operate',
  'POST /api/plan-items/:id/keep': 'operate',
  'POST /api/projects': 'operate',
  'PATCH /api/projects/:id': 'operate',
  'POST /api/projects/:id/finish': 'operate',
  'POST /api/projects/:id/looks': 'operate',
  'POST /api/projects/:id/looks/back': 'operate',
  'POST /api/projects/:id/looks/choose': 'operate',
  'POST /api/projects/:id/mock': 'operate',
  'POST /api/projects/:id/mock/back': 'operate',
  'POST /api/projects/:id/mock/parts': 'operate',
  'POST /api/projects/:id/promises': 'operate',
  'POST /api/projects/:id/promises/back': 'operate',
  'POST /api/projects/:id/confirm': 'operate',
  'POST /api/projects/:id/promises/lines': 'operate',
  'PATCH /api/projects/:id/promises/lines/:line': 'operate',
  'DELETE /api/projects/:id/promises/lines/:line': 'operate',
  'POST /api/projects/:id/read': 'operate',
  'POST /api/projects/:id/read/areas': 'operate',
  'POST /api/projects/:id/start-talk': 'operate',
  'POST /api/projects/:id/start-talk/use': 'operate',
  'POST /api/questions/:id/answer': 'operate',
  'POST /api/questions/:id/dismiss': 'operate',
  'POST /api/projects/:project/rules': 'operate',
  'PATCH /api/rules/:id': 'operate',
  'POST /api/rules/:id/move': 'operate',
  'DELETE /api/rules/:id': 'operate',
  'POST /api/projects/:project/areas': 'operate',
  'PATCH /api/projects/:project/approvals': 'operate',
  'PATCH /api/projects/:project/checks': 'operate',
  'PATCH /api/areas/:id': 'operate',
  'POST /api/projects/:project/lessons': 'operate',
  'PATCH /api/lessons/:id': 'operate',
  'DELETE /api/areas/:id': 'operate',
  'POST /api/tasks/:id/assign': 'operate',
  'POST /api/tasks/:id/hint': 'operate',
  'POST /api/tasks/:id/start': 'operate',
  'POST /api/tasks/:id/stop': 'operate',
  'PATCH /api/me/prefs': 'operate',
  // by the token rule; the route itself also refuses an operate token (server/routes/sample.ts)
  'POST /api/sample': 'operate',
  'DELETE /api/sample': 'operate',
  'POST /api/undo/:changeId': 'operate',
  // the keys to the house (full)
  'GET /api/backups': 'full',
  'POST /api/backups': 'full',
  'POST /api/backups/:kind/:name/restore': 'full',
  'POST /api/machines/join-code': 'full',
  'POST /api/auth/change-password': 'full',
  'GET /api/tokens': 'full',
  'POST /api/tokens': 'full',
  'DELETE /api/tokens/:id': 'full',
  'PUT /api/providers/:id/models': 'operate',
  'POST /api/providers/connect': 'full',
  'PUT /api/providers/:id/key': 'full',
  'DELETE /api/providers/:id/key': 'full',
  'PATCH /api/providers/:id': 'full',
  'DELETE /api/providers/:id': 'full',
  // a machine's own token
  'POST /api/runner/hello': 'runner',
  'POST /api/runner/heartbeat': 'runner',
  'POST /api/runner/worktrees': 'runner',
  'POST /api/runner/claim': 'runner',
  'POST /api/runner/jobs/:id/events': 'runner',
  'PUT /api/runner/jobs/:id/log': 'runner',
  'POST /api/runner/jobs/:id/finish': 'runner',
};

/** Routes answered before the login check, so no token is needed. Each with why. */
const NO_TOKEN: Record<string, string> = {
  'GET /api/health': 'the version and commit only; used by the update check and monitors',
  'GET /api/auth/status': 'the login page asks whether a password is set',
  'POST /api/auth/login': 'this is how a person logs in',
  'POST /api/auth/logout': 'ends the caller\'s own login; works without one',
  'GET /install-runner.sh': 'a new machine downloads it before it has any token',
  'GET /runner-package.tgz': 'a new machine downloads it before it has any token',
  'POST /api/runner/join': 'a machine joining spends a one-time join code and has no token yet',
  'GET /assets/*': 'static files: a plain "reload" message for a file that is gone',
  'GET *': 'the web app page itself',
};

interface Reg { key: string; method: string; path: string }

function sources(): string[] {
  const files = [...readdirSync('server/routes').filter((f) => f.endsWith('.ts')).map((f) => `server/routes/${f}`), 'server/app.ts', 'server/http/guard.ts'];
  return files.map((f) => readFileSync(f, 'utf8'));
}

function registered(): Reg[] {
  const out: Reg[] = [];
  for (const text of sources()) {
    for (const m of text.matchAll(/app\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)) {
      const method = m[1].toUpperCase();
      out.push({ key: `${method} ${m[2]}`, method, path: m[2] });
    }
  }
  return out;
}

/** A real-looking path for a registered one: ':id' parts and a trailing '*' get a sample value. */
const sample = (path: string) => path.replace(/:[A-Za-z]+/g, 'sample1').replace(/\*/g, 'sample');

test('the scan finds the routes (a broken scan must not pass for an empty one)', () => {
  const regs = registered();
  assert.ok(regs.length > 60, `only ${regs.length} routes found`);
  assert.ok(regs.some((r) => r.key === 'GET /api/health') && regs.some((r) => r.key === 'POST /api/tokens') && regs.some((r) => r.key === 'POST /api/runner/claim'));
});

test('every registered route is in a table, and every table line is a registered route', () => {
  const keys = new Set(registered().map((r) => r.key));
  for (const k of keys) assert.ok(k in LEVELS || k in NO_TOKEN, `${k} is registered but has no stated power level: add it to LEVELS (or to NO_TOKEN with the reason)`);
  for (const k of [...Object.keys(LEVELS), ...Object.keys(NO_TOKEN)]) assert.ok(keys.has(k), `${k} is in the table but no longer registered: remove it`);
  for (const k of Object.keys(LEVELS)) assert.ok(!(k in NO_TOKEN), `${k} is in both tables`);
});

test('scopeNeeded gives each route the level the table states', () => {
  for (const [k, level] of Object.entries(LEVELS)) {
    const [method, path] = k.split(' ');
    assert.equal(scopeNeeded(method, sample(path)), level, `${k} needs a different power level than the table says`);
  }
});

test('tokenMay agrees with the stated level for every level above and below it', () => {
  for (const [k, level] of Object.entries(LEVELS)) {
    const [method, path] = k.split(' ');
    const p = sample(path);
    for (const scope of TOKEN_SCOPES) {
      const want = level === 'runner' ? scope === 'runner'
        : scope !== 'runner' && TOKEN_SCOPES.indexOf(scope) >= TOKEN_SCOPES.indexOf(level);
      assert.equal(tokenMay(scope, method, p), want, `${k}: a ${scope} token ${want ? 'should' : 'should not'} be allowed (stated level ${level})`);
    }
  }
});

test('a runner token may call only the /api/runner routes', () => {
  for (const r of registered()) {
    const p = sample(r.path);
    assert.equal(tokenMay('runner', r.method, p), r.path.startsWith('/api/runner/'), `${r.key}: runner token access is wrong`);
  }
});

test('no person\'s token may call a machine route, and an unknown level may call nothing', () => {
  for (const r of registered().filter((x) => x.path.startsWith('/api/runner/'))) {
    for (const s of ['read', 'operate', 'full']) assert.equal(tokenMay(s, r.method, sample(r.path)), false, `${r.key}: a ${s} token must not reach it`);
  }
  for (const k of Object.keys(LEVELS)) { const [m, p] = k.split(' '); assert.equal(tokenMay('bogus', m, sample(p)), false, k); }
});
